const fs = require('fs');
const chokidar = require('chokidar');
const db = require('./db');
const notes = require('./notes');
const { hashFile, statAsync, missingPaths } = require('./hash');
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
 * Emits normalized events through `onEvent` ('added' and 'moved' also carry the
 * image's { noteId, note }: null without one, absent while still being checked,
 * in which case a 'note' event follows if there is one):
 *   { type: 'added',   filePath, size, mtimeMs, tracked: false }
 *   { type: 'changed', filePath, size, mtimeMs }
 *   { type: 'removed', filePath, tracked: false }   — untracked file deleted
 *   { type: 'lost',    filePath, fileId }           — tracked file deleted
 *   { type: 'moved',   filePath, from, fileId, size, mtimeMs } — new file matched a lost row
 *   { type: 'note',    filePath, noteId, note }     — note found by reading the file
 *   { type: 'ready' }                               — initial scan finished
 *   { type: 'groups' }                              — files left; groups changed
 *   { type: 'error',   message, code }
 *
 * Identity model:
 * - Untagged files are never hashed or written to the DB — they're just
 *   reported to the UI as plain filesystem entries.
 * - A file only gets a DB row once the user tags/groups it (see
 *   ensureTracked below), at which point it gets hashed and inserted.
 * - When a *tracked* file disappears (external move/rename/delete), its row
 *   is kept with path = NULL ("lost") rather than deleted, so tags survive.
 * - When any file appears, if its size matches a currently-lost row, we hash
 *   it and compare; a match re-points that row's path (a "recovered" move).
 *   No match means it's an unrelated new file — left untracked until tagged.
 */
// Max concurrent full-file hashes. When a lost row exists, every same-size
// file the scan sees is hashed; unbounded, that is hundreds of simultaneous
// read streams (EMFILE) racing 'ready'.
const MAX_CONCURRENT_HASHES = 4;
// Note lookups run behind the scan and get their own, smaller budget, so they
// never hold up the hashes that 'ready' waits for.
const MAX_CONCURRENT_NOTE_HASHES = 2;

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
  const limitNotes = createLimiter(MAX_CONCURRENT_NOTE_HASHES);
  const pending = new Set(); // in-flight handleAdd promises; 'ready' waits on them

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

  // db.markLost() nulls out a row's path column (that's what "lost" means
  // in the schema), so by the time handleAdd re-queries db.getLost() the
  // row's own `path` field can no longer say where it used to be. Track the
  // pre-lost path here, keyed by row id, so a matching 'add' can report a
  // real `from` in its 'moved' event instead of null.
  const lastKnownPath = new Map();
  // Paths reported lost ahead of their unlink event (see loseRenamedRow).
  const reportedLost = new Set();

  // A rename of a tracked file can reach us as add(new) BEFORE unlink(old).
  // At add time nothing is lost yet, so the new path is reported as a plain
  // untracked file; remember such adds briefly so handleUnlink can pair them.
  const RECENT_ADD_MS = 30000;
  const recentAdds = new Map(); // filePath -> { size, mtimeMs, at }, oldest first
  // Runs for every file of a scan, so it stops at the first entry still fresh.
  function expireRecentAdds() {
    const cutoff = Date.now() - RECENT_ADD_MS;
    for (const [p, r] of recentAdds) {
      if (r.at >= cutoff) break;
      recentAdds.delete(p);
    }
  }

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

  const noteTimers = new Map(); // filePath -> debounce timer for 'change'
  const NONE = { noteId: null, note: null };

  // Reads the file if need be and reports its note in a 'note' event.
  async function checkNote(filePath, size, mtimeMs) {
    const limit = (fn) => limitNotes(() => (closed ? Promise.reject(new Error('watcher closed')) : fn()));
    try {
      const found = await notes.resolveNote(database, filePath, size, mtimeMs, limit);
      onEvent({ type: 'note', filePath, ...(found || NONE) });
    } catch (err) {
      if (!closed) console.error('[watcher] note lookup failed for', filePath, err);
    }
  }

  // The note fields for an 'added'/'moved' event. Never waits for a hash: the
  // event must go out before the file's own unlink can overtake it.
  function noteFields(filePath, size, mtimeMs) {
    const { found, settled } = notes.peekNote(database, filePath, size, mtimeMs);
    if (!settled) checkNote(filePath, size, mtimeMs);
    return found || (settled ? NONE : {});
  }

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
    try {
      await reconcileMissing();
      await notes.pruneMissing(database, rootDir);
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
      // Renamed while unwatched: the scan may already have reported the new name.
      await rematchRecentAdd(row, filePath);
    }
  }

  async function handleAdd(filePath, stats) {
    if (!isImage(filePath)) return;
    reportedLost.delete(filePath); // back again

    let size, mtimeMs;
    try {
      ({ size, mtimeMs } = stats ? { size: stats.size, mtimeMs: Math.round(stats.mtimeMs) } : await statAsync(filePath));
    } catch {
      return; // vanished between the event and the stat; unlink will follow
    }
    // A path with a row of its own can't take a lost one too (paths are unique),
    // even when an identical copy of it has been lost.
    const candidates = db.getByPath(database, filePath) ? [] : db.getLostBySize(database, size);

    // A hash failure (file mid-write, EMFILE, vanished) must never swallow the
    // file: fall through and report it as a plain added file.
    let hash = null;
    if (candidates.length) {
      try { hash = await limitHash(() => hashFile(filePath)); } catch { hash = null; }
    }
    if (hash !== null) await loseRenamedRow(hash, filePath);
    if (closed) return;
    const row = hash === null ? null : findLostRow(hash, filePath);
    if (row) {
      const from = lastKnownPath.get(row.id) ?? null;
      lastKnownPath.delete(row.id);
      db.reattachPath(database, row.id, filePath, mtimeMs);
      onEvent({
        type: 'moved', filePath, from, fileId: row.id, size, mtimeMs,
        tags: db.getTagsForFile(database, row.id), ...noteFields(filePath, size, mtimeMs),
      });
      return;
    }

    expireRecentAdds();
    recentAdds.delete(filePath); // re-adding moves it to the end
    recentAdds.set(filePath, { size, mtimeMs, at: Date.now() });
    onEvent({ type: 'added', filePath, size, mtimeMs, tracked: false, ...noteFields(filePath, size, mtimeMs) });
  }

  // The new name of a renamed file can arrive before the old one's unlink. With
  // an identical copy already lost, the new name would take the copy's row, so
  // mark the renamed file's own row lost now, making it the latest to go.
  async function loseRenamedRow(hash, filePath) {
    for (const { id, path: oldPath } of db.getAllByHash(database, hash)) {
      if (!oldPath || oldPath === filePath || await isCopyOf(oldPath, filePath)) continue;
      if (closed) return;
      if (db.getById(database, id).path !== oldPath) continue; // its unlink came while we were checking
      reportedLost.add(oldPath);
      loseRow(id, oldPath);
      return;
    }
  }

  // The lost row a new file belongs to: the one last seen at that very path,
  // otherwise the latest to go. Read after hashing, as rows may have been lost
  // or claimed in the meantime.
  function findLostRow(hash, filePath) {
    if (db.getByPath(database, filePath)) return null;
    const lost = db.getAllByHash(database, hash).filter((row) => !row.path);
    return lost.find((row) => lastKnownPath.get(row.id) === filePath)
      || lost.sort((a, b) => b.lost_at - a.lost_at)[0];
  }

  function loseRow(id, filePath) {
    lastKnownPath.set(id, filePath);
    db.markLost(database, filePath);
    onEvent({ type: 'lost', filePath, fileId: id });
    noteDeparture(id, filePath);
  }

  // Unlink-after-add half of a rename: find a just-reported untracked file with
  // the same content and re-attach the lost row (and its tags) to it.
  async function rematchRecentAdd(row, oldPath) {
    expireRecentAdds();
    for (const [newPath, r] of recentAdds) {
      if (r.size !== row.size || newPath === oldPath) continue;
      let hash;
      try { hash = await limitHash(() => hashFile(newPath)); } catch { continue; }
      if (closed) return;
      if (db.getById(database, row.id).path) return; // claimed by another add meanwhile
      if (hash !== row.hash || db.getByPath(database, newPath)) continue;
      recentAdds.delete(newPath);
      lastKnownPath.delete(row.id);
      db.reattachPath(database, row.id, newPath, r.mtimeMs);
      onEvent({ type: 'moved', filePath: newPath, from: oldPath, fileId: row.id, size: r.size, mtimeMs: r.mtimeMs, tags: db.getTagsForFile(database, row.id) });
      return;
    }
  }

  async function handleChange(filePath, stats) {
    if (!isImage(filePath)) return;
    try {
      const { size, mtimeMs } = stats ? { size: stats.size, mtimeMs: Math.round(stats.mtimeMs) } : await statAsync(filePath);
      onEvent({ type: 'changed', filePath, size, mtimeMs });
      // Wait for the writes to settle before hashing the new content.
      clearTimeout(noteTimers.get(filePath));
      noteTimers.set(filePath, setTimeout(async () => {
        noteTimers.delete(filePath);
        try {
          const now = await statAsync(filePath);
          await checkNote(filePath, now.size, now.mtimeMs);
        } catch { /* gone again */ }
      }, 500));
    } catch {
      // Gone again; the unlink event covers it.
    }
  }

  function handleUnlink(filePath) {
    if (!isImage(filePath)) return;

    recentAdds.delete(filePath);
    const alreadyReported = reportedLost.delete(filePath);
    // Delayed so that an editor's delete-and-rewrite save keeps its note.
    setTimeout(() => notes.forgetIfDeleted(database, rootDir, filePath), 5000);
    const row = db.getByPath(database, filePath);
    if (row && isUnmounted(filePath)) {
      onEvent({ type: 'lost', filePath, fileId: row.id }); // unavailable, but still tracked here
    } else if (row) {
      loseRow(row.id, filePath);
      track(rematchRecentAdd(row, filePath).catch((err) => console.error('[watcher] rematch failed', err)));
    } else if (!alreadyReported) {
      onEvent({ type: 'removed', filePath, tracked: false });
    }
  }

  return watcher;
}

// Whether a tracked file is still at trackedPath, making filePath a copy of it
// rather than its new location. A path that can't be reached (permissions, an
// unmounted drive) counts as still there; the same file under another name
// (a case-only rename) doesn't count as a copy.
async function isCopyOf(trackedPath, filePath) {
  if (isUnmounted(trackedPath)) return true;
  try {
    const [a, b] = await Promise.all([fs.promises.stat(trackedPath), fs.promises.stat(filePath)]);
    return a.ino !== b.ino || a.dev !== b.dev;
  } catch (err) {
    return err.code !== 'ENOENT' && err.code !== 'ENOTDIR';
  }
}

// Called when the user tags/groups a file that doesn't have a DB row yet.
// This is the only place a file gets hashed proactively. An identical copy of a
// tracked file gets a row of its own, so it takes neither tags nor group.
async function ensureTracked(database, filePath) {
  const existing = db.getByPath(database, filePath);
  if (existing) return existing;

  const { size, mtimeMs } = await statAsync(filePath);
  const hash = await hashFile(filePath);

  for (const { id, path: trackedPath } of db.getAllByHash(database, hash)) {
    if (trackedPath && await isCopyOf(trackedPath, filePath)) continue;
    // Lost or renamed: re-point it, unless it was claimed while we were checking.
    const now = db.getById(database, id);
    if (now.path && now.path !== trackedPath) continue;
    db.reattachPath(database, id, filePath, mtimeMs);
    return db.getById(database, id);
  }

  return db.getByPath(database, filePath) || db.insertFile(database, { hash, filePath, size, mtimeMs });
}

module.exports = { createWatcher, ensureTracked, isImage };
