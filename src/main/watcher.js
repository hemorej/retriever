const fs = require('fs');
const chokidar = require('chokidar');
const db = require('./db');
const { hashFile, statAsync, missingPaths } = require('./hash');
const path = require('path');
const { createLimiter } = require('./limit');

const DOTFILE = /(^|[/\\])\../;
const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.tif', '.tiff']);

// Case-insensitive extension check against IMAGE_EXTENSIONS. Keep in sync with
// NON_IMAGE_NOTE_EXCLUDE in main/index.js, which must list the same set.
function isImage(filePath) {
  const ext = filePath.slice(filePath.lastIndexOf('.')).toLowerCase();
  return IMAGE_EXTENSIONS.has(ext);
}

/**
 * Watches rootDir for image files and reconciles the on-disk state against
 * the hash-identity DB.
 *
 * Emits normalized events through `onEvent`. `tags` and `note` are the file's
 * own ([] and '' for an untracked one):
 *   { type: 'added',   filePath, size, mtimeMs, tags, note }
 *   { type: 'changed', filePath, size, mtimeMs }
 *   { type: 'removed', filePath, tracked: false }   — untracked file deleted
 *   { type: 'recased', from, to }                   — only the case of a path changed
 *   { type: 'lost',    filePath, fileId }           — tracked file deleted
 *   { type: 'moved',   filePath, from, fileId, size, mtimeMs, tags, note } — new file matched a lost row
 *   { type: 'tags',    filePath, tags }             — a changed file turned out to be tracked
 *   { type: 'note',    filePath, note }             — likewise
 *   { type: 'ready' }                               — initial scan finished
 *   { type: 'groups' }                              — files left; groups changed
 *   { type: 'error',   message, code }
 *
 * Identity model (the rules are in REVIEW.md):
 * - A file gets a DB row once the user tags, groups or notes it (see
 *   ensureTracked below), or when it is a copy of one that has a row.
 * - While a tracked file stays at its path, an edit updates the row's hash.
 * - When a *tracked* file disappears (external move/rename/delete), its row
 *   is kept with path = NULL ("lost") rather than deleted.
 * - A file that appears with a tracked file's size is hashed if it could be a
 *   moved file (takes the row) or a copy (gets a row of its own).
 */
// Max concurrent full-file hashes. Every file the scan sees with a tracked
// file's size is hashed; unbounded, that is hundreds of simultaneous read
// streams (EMFILE) racing 'ready'.
const MAX_CONCURRENT_HASHES = 4;
// A row lost this recently is taken to be the other half of a rename or move.
const RECENT_LOSS_MS = 30000;
// A new file at a path just vacated is an editor's delete-and-rewrite save.
const REWRITE_MS = 5000;
// How long a changed file must be quiet before it is read.
const CHANGE_SETTLE_MS = 500;

// Whether filePath is on an external drive or network share that isn't mounted.
// Its files aren't gone, so they must keep their paths: marking them lost means
// hashing every one of them again when the drive returns.
function isUnmounted(filePath) {
  const mount = /^\/Volumes\/[^/]+/.exec(filePath);
  return !!mount && !fs.existsSync(mount[0]);
}

function createWatcher({ rootDir, database, onEvent: emit }) {
  // Once closed (tab switch / rescan), in-flight async handlers must not leak
  // events from the old root into the new one.
  let closed = false;
  const onEvent = (evt) => { if (!closed) emit(evt); };
  const limitHash = createLimiter(MAX_CONCURRENT_HASHES);
  const pending = new Set(); // in-flight reconciliations; 'ready' waits on them
  const matching = new Set(); // identifications that may still claim a row
  const inPlace = new Set(); // tracked paths found on disk during the first scan
  let scanned = false;

  const watcher = chokidar.watch(rootDir, {
    ignoreInitial: false,
    depth: undefined,
    // Dotfiles/.DS_Store churn constantly and are never images; skip them to
    // cut needless CPU/event overhead. (The thumbnail cache lives in
    // userData, outside any normally-watched root, so it needs no exclusion
    // here — but watching a root that contains userData would pick up its
    // own cache writes.)
    // Non-image files (raw/video/documents) are skipped here so they never
    // become events at all; `stats` is undefined on chokidar's first probe of
    // a path, in which case it's left alone (it may be a directory).
    ignored: (p, stats) => DOTFILE.test(p) || !!(stats && stats.isFile() && !isImage(p)),
    // Hand 'add'/'change' the stats chokidar already collected instead of
    // stat-ing every file a second time during the initial scan.
    alwaysStat: true,
    // useFsEvents (macOS) / native backends stay on by default — polling
    // would burn CPU continuously and is only a fallback for filesystems
    // that don't support native watch events (e.g. some network mounts).
    // awaitWriteFinish is deliberately off: it stat-polls every file (the
    // initial scan included) and delays each 'add' by its stability window.
    // Nothing here reads file contents on add, and a file still being written
    // is corrected by the 'change' handler below.
  });

  // Paths reported lost ahead of their unlink event (see loseRenamedRow).
  const reportedLost = new Set();

  // Files that went missing may only have been renamed, so their groups are
  // settled once things have been quiet and any re-matching has finished.
  const GROUP_SETTLE_MS = 2000;
  const departures = new Map(); // file id -> path it left
  let settleTimer = null;
  function noteDeparture(id, filePath) {
    departures.set(id, filePath);
    clearTimeout(settleTimer);
    settleTimer = setTimeout(async () => {
      while (pending.size && !closed) await Promise.allSettled([...pending]);
      const batch = new Map(departures);
      departures.clear();
      try {
        if (db.settleGroups(database, batch)) onEvent({ type: 'groups' });
      } catch (err) { console.error('[watcher] group cleanup failed', err); }
    }, GROUP_SETTLE_MS);
  }

  function track(promise) {
    const p = promise.finally(() => pending.delete(p));
    pending.add(p);
    return p;
  }

  const origClose = watcher.close.bind(watcher);
  watcher.close = () => { closed = true; return origClose(); };

  // Lowercased path -> the path as listed. chokidar never reports the old name
  // of a case-only rename on a disk that ignores case, so it is spotted here.
  const listed = new Map();

  const changeTimers = new Map(); // filePath -> debounce timer for 'change'

  // What the UI shows for a row.
  const fields = (row) => ({
    tags: row ? db.getTagsForFile(database, row.id) : [],
    note: (row && row.note) || '',
  });

  watcher.on('add', (filePath, stats) => {
    track(handleAdd(filePath, stats)
      .catch((err) => console.error('[watcher] handleAdd failed for', filePath, err)));
  });
  watcher.on('change', (filePath, stats) => handleChange(filePath, stats));
  watcher.on('unlink', (filePath) => handleUnlink(filePath));
  watcher.on('error', (err) => onEvent({ type: 'error', message: err.message, code: err.code }));
  watcher.on('ready', async () => {
    // Hash-matching adds finish after chokidar's scan does; hold 'ready' until
    // they've reported so the renderer doesn't prune seeded tiles whose
    // 'added' is merely late.
    while (pending.size && !closed) await Promise.allSettled([...pending]);
    if (closed) return;
    scanned = true;
    try {
      await reconcileMissing();
    } catch (err) { console.error('[watcher] reconcile failed', err); }
    onEvent({ type: 'ready' });
  });

  // Tracked rows under rootDir whose file is gone but whose unlink we never
  // saw (missed/coalesced fs event): mark them lost so they stop shadowing.
  async function reconcileMissing() {
    if (isUnmounted(rootDir)) return;
    const prefix = rootDir.endsWith('/') ? rootDir : rootDir + '/';
    const rows = db.getTrackedUnder(database, prefix);
    const missing = await missingPaths(rows.map((row) => row.path));
    if (closed || isUnmounted(rootDir)) return;
    for (const filePath of missing) {
      const row = db.getByPath(database, filePath);
      if (!row || fs.existsSync(filePath)) continue; // moved on, or back again, while we were checking
      loseRow(row.id, filePath);
    }
  }

  const statsOf = (st) => ({ size: st.size, mtimeMs: Math.round(st.mtimeMs), ctimeMs: Math.round(st.ctimeMs) });

  async function handleAdd(filePath, stats) {
    if (!isImage(filePath)) return;
    reportedLost.delete(filePath); // back again

    let st;
    try {
      st = statsOf(stats || await fs.promises.stat(filePath));
    } catch {
      return; // vanished between the event and the stat; unlink will follow
    }
    const { size, mtimeMs } = st;
    const key = filePath.toLowerCase();
    const prior = listed.get(key);
    listed.set(key, filePath);
    if (prior && prior !== filePath && isRecased(prior, filePath)) onEvent({ type: 'recased', from: prior, to: filePath });
    // A failure here (file mid-write, EMFILE) must never swallow the file.
    let match = {};
    try { match = await identify(filePath, st); } catch (err) {
      console.error('[watcher] identify failed for', filePath, err);
      match = { row: db.getByPath(database, filePath) };
    }
    if (closed || !fs.existsSync(filePath)) return;

    const { row, movedFrom } = match;
    if (movedFrom !== undefined) {
      onEvent({ type: 'moved', filePath, from: movedFrom, fileId: row.id, size, mtimeMs, ...fields(row) });
    } else {
      onEvent({ type: 'added', filePath, size, mtimeMs, ...fields(row) });
    }
  }

  // The row of the file now at filePath, as { row, movedFrom }: movedFrom is
  // set when a lost row was re-attached. {} for a file that has none.
  async function identify(filePath, st) {
    let done;
    const turn = new Promise((resolve) => { done = resolve; });
    matching.add(turn);
    const settle = () => { matching.delete(turn); done(); };
    try {
      return await matchRow(filePath, st, settle);
    } finally {
      settle();
    }
  }

  // Whether filePath could be a tracked file's move or copy: one of its size is
  // lost, was tracked before filePath was written, or has left its path (which
  // ctime alone doesn't show, as exFAT keeps it on rename).
  async function mayBeTracked(filePath, { size, ctimeMs }) {
    if (db.hasCandidate(database, size, ctimeMs)) return true;
    for (const other of db.getPathsOfSize(database, size)) {
      if (inPlace.has(other)) continue;
      if (!await isCopyOf(other, filePath)) return true;
      if (!scanned) inPlace.add(other);
    }
    return false;
  }

  async function matchRow(filePath, st, settle) {
    const { size, mtimeMs, ctimeMs } = st;
    const own = db.getByPath(database, filePath);
    if (own) {
      if (own.size === size && own.mtime_ms === mtimeMs) return { row: own };
      if (!await followEdit(own, filePath, st)) return { row: db.getByPath(database, filePath) };
    }
    if (!size) return {}; // usually a file caught mid-write

    let hash = null;
    if (await mayBeTracked(filePath, st)) {
      hash = db.getCheckedHash(database, filePath, size, ctimeMs);
      if (!hash) {
        hash = await limitHash(() => hashFile(filePath));
        db.setCheckedHash(database, filePath, hash, size, ctimeMs);
      }
      await loseRenamedRow(hash, filePath);
    }
    // Rows with this content whose file is still where they say.
    const originals = [];
    for (const row of hash ? db.getAllByHash(database, hash) : []) {
      if (row.path && row.path !== filePath && await isCopyOf(row.path, filePath)) originals.push(row);
    }
    // A new file at a vacated path may be a rewrite of the one there, unless an
    // identification already under way claims that row first.
    const since = Date.now() - REWRITE_MS;
    if (db.getLostAt(database, filePath, since)) {
      hash = hash || await limitHash(() => hashFile(filePath));
      settle(); // so that two of these don't wait on each other
      await Promise.allSettled([...matching]);
    }
    if (closed) return {};

    // No awaits from here, so two files can't claim the same row.
    const current = db.getByPath(database, filePath);
    if (current) return { row: current };
    const lost = hash ? db.getAllByHash(database, hash).filter((row) => !row.path) : [];
    const claim = (row) => {
      db.reattachPath(database, row.id, filePath, mtimeMs);
      return { row: db.getById(database, row.id), movedFrom: row.lost_path };
    };
    // The one last seen right here, else the one that just left.
    const returning = lost.find((row) => row.lost_path === filePath) || bestMatch(
      lost.filter((row) => row.lost_at > Date.now() - RECENT_LOSS_MS), filePath, (row) => row.lost_path);
    if (returning) return claim(returning);

    if (originals.length) {
      // A copy was written after its original was tracked. An identical file
      // that was already there before is left alone.
      const source = bestMatch(originals.filter((row) => row.created_at < ctimeMs), filePath, (row) => row.path);
      const copy = source && db.copyFile(database, source.path, filePath, st);
      return copy ? { row: copy } : {};
    }
    // Moved between folders while neither was watched, or restored.
    const older = bestMatch(lost, filePath, (row) => row.lost_path);
    if (older) return claim(older);

    const vacated = db.getLostAt(database, filePath, since);
    if (!vacated || !hash) return {};
    db.updateContent(database, vacated.id, hash, size, mtimeMs);
    return claim(vacated);
  }

  // A tracked file was rewritten where it is: its row follows the new content.
  // Unless that content belongs to a tracked file that is gone from elsewhere,
  // i.e. another file was renamed over this one: then returns true, with the
  // path's own row marked lost.
  async function followEdit(row, filePath, { size, mtimeMs }) {
    if (!size) return false;
    const hash = await limitHash(() => hashFile(filePath));
    if (closed || db.getById(database, row.id)?.path !== filePath) return false;
    const replaced = hash !== row.hash && db.getAllByHash(database, hash).some((other) => (
      other.path ? !isUnmounted(other.path) && !fs.existsSync(other.path) : other.lost_at > Date.now() - RECENT_LOSS_MS
    ));
    if (replaced) loseRow(row.id, filePath);
    else db.updateContent(database, row.id, hash, size, mtimeMs);
    return replaced;
  }

  // The new name of a renamed file can arrive before the old one's unlink, so
  // mark the renamed file's row lost now.
  async function loseRenamedRow(hash, filePath) {
    const rows = db.getAllByHash(database, hash).filter((row) => row.path && row.path !== filePath);
    while (rows.length) {
      const row = bestMatch(rows, filePath, (r) => r.path);
      rows.splice(rows.indexOf(row), 1);
      if (await isCopyOf(row.path, filePath)) continue;
      if (closed) return;
      if (db.getById(database, row.id).path !== row.path) continue; // its unlink came while we were checking
      reportedLost.add(row.path);
      loseRow(row.id, row.path);
      return;
    }
  }

  function loseRow(id, filePath) {
    db.markLost(database, filePath);
    onEvent({ type: 'lost', filePath, fileId: id });
    noteDeparture(id, filePath);
  }

  async function handleChange(filePath, stats) {
    if (!isImage(filePath)) return;
    try {
      const { size, mtimeMs } = statsOf(stats || await fs.promises.stat(filePath));
      onEvent({ type: 'changed', filePath, size, mtimeMs });
    } catch {
      return; // gone again; the unlink event covers it
    }
    // Wait for the writes to settle before reading the new content. A large
    // copy is only recognised here, having been added while half written.
    clearTimeout(changeTimers.get(filePath));
    changeTimers.set(filePath, setTimeout(() => {
      changeTimers.delete(filePath);
      if (closed) return;
      track((async () => {
        const st = statsOf(await fs.promises.stat(filePath));
        const { row, movedFrom } = await identify(filePath, st);
        if (!row) return;
        if (movedFrom !== undefined) {
          onEvent({ type: 'moved', filePath, from: movedFrom, fileId: row.id, size: st.size, mtimeMs: st.mtimeMs, ...fields(row) });
        } else {
          const { tags, note } = fields(row);
          onEvent({ type: 'tags', filePath, tags });
          onEvent({ type: 'note', filePath, note });
        }
      })().catch((err) => {
        if (err.code !== 'ENOENT') console.error('[watcher] change failed for', filePath, err);
      }));
    }, CHANGE_SETTLE_MS));
  }

  function handleUnlink(filePath) {
    if (!isImage(filePath)) return;

    clearTimeout(changeTimers.get(filePath));
    if (listed.get(filePath.toLowerCase()) === filePath) listed.delete(filePath.toLowerCase());
    db.forgetCheckedHash(database, filePath);
    const alreadyReported = reportedLost.delete(filePath);
    const row = db.getByPath(database, filePath);
    if (row && isUnmounted(filePath)) {
      onEvent({ type: 'lost', filePath, fileId: row.id }); // unavailable, but still tracked here
    } else if (row) {
      loseRow(row.id, filePath);
    } else if (!alreadyReported) {
      onEvent({ type: 'removed', filePath, tracked: false });
    }
  }

  return watcher;
}

// Whether `from` is only the old spelling of `to`. Not so if a folder still
// lists the old name: on a disk that heeds case, one may be a link to the other.
function isRecased(from, to) {
  try {
    if (fs.realpathSync.native(from) !== fs.realpathSync.native(to)) return false;
    for (let a = from, b = to; a !== b; a = path.dirname(a), b = path.dirname(b)) {
      const name = path.basename(a);
      if (name !== path.basename(b) && fs.readdirSync(path.dirname(a)).includes(name)) return false;
    }
    return true;
  } catch {
    return false;
  }
}

// Of rows that match by content, the one most likely to be filePath: same file
// name, then same folder name, then the latest to be lost.
function bestMatch(rows, filePath, pathOf) {
  const score = (row) => {
    const other = pathOf(row) || '';
    return (path.basename(other) === path.basename(filePath) ? 2 : 0)
      + (path.basename(path.dirname(other)) === path.basename(path.dirname(filePath)) ? 1 : 0);
  };
  return [...rows].sort((a, b) => score(b) - score(a) || (b.lost_at || 0) - (a.lost_at || 0))[0];
}

// Whether a tracked file is still at trackedPath, making filePath a copy of it
// rather than its new location. A path that can't be reached (permissions, an
// unmounted drive) counts as still there, as does a hard link or symlink to it;
// the same file respelled by case alone is a rename, not a copy.
async function isCopyOf(trackedPath, filePath) {
  if (isUnmounted(trackedPath)) return true;
  try {
    // bigint: exFAT inode numbers don't survive as JavaScript numbers.
    const [a, b] = await Promise.all([trackedPath, filePath].map((p) => fs.promises.stat(p, { bigint: true })));
    if (a.ino !== b.ino || a.dev !== b.dev) return true;
    const real = await fs.promises.realpath(trackedPath); // as spelled on disk
    return real === trackedPath || real.toLowerCase() !== trackedPath.toLowerCase();
  } catch (err) {
    return err.code !== 'ENOENT' && err.code !== 'ENOTDIR';
  }
}

// Called when the user tags, groups or notes a file that doesn't have a row
// yet. It starts afresh: the watcher has already matched moved files and copies.
async function ensureTracked(database, filePath) {
  const existing = db.getByPath(database, filePath);
  if (existing) return existing;

  const { size, mtimeMs } = await statAsync(filePath);
  const hash = await hashFile(filePath);
  return db.getByPath(database, filePath) || db.insertFile(database, { hash, filePath, size, mtimeMs });
}

module.exports = { createWatcher, ensureTracked, isImage };
