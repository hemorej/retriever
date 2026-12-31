// Must be set before any fs/hash work touches libuv's thread pool — the
// default of 4 threads bottlenecks concurrent hashing/thumbnailing well
// before CPU is actually the limit on modern machines.
process.env.UV_THREADPOOL_SIZE = String(Math.max(4, require('os').cpus().length));

const { app, BrowserWindow, ipcMain, dialog, shell, Menu, systemPreferences } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { execFile } = require('child_process');
const db = require('./db');
const { createWatcher, ensureTracked } = require('./watcher');
const { stripBuffer } = require('./metadata');
const { rotateFiles } = require('./rotate');
const { hashFile, statAsync, missingPaths } = require('./hash');
const { mapLimit } = require('./limit');
const { readDimensions } = require('./dimensions');
const thumbnails = require('./thumbnails');
const PDFDocument = require('pdfkit');

// We're a local file-browsing app, not a web app — no need for Chromium's
// HTTP disk cache to grow unbounded on disk.
app.commandLine.appendSwitch('disk-cache-size', String(50 * 1024 * 1024));

// electron-builder's productName ("Retriever") only applies to packaged
// builds; `electron .` in dev otherwise shows "Electron" in the menu bar.
app.setName('Retriever');

let mainWindow;
let database;
let watcher;
let watchedRoot;
let sessionPath;
let lastDestPath;

const EXTERNAL_EDITOR_APP = '/Applications/Affinity Photo 2.app';
const PREVIEW_MAX_DIMENSION = 2000;
const MAX_TRACKING = 4; // files hashed at once when tagging or grouping a selection

// Same "-2, -3, …" collision scheme as duplicate-file, generalized to an
// arbitrary destination directory (move/copy land files there, possibly
// alongside a file of the same name that's unrelated to the one being moved).
function uniqueDestPath(destDir, filePath) {
  const ext = path.extname(filePath);
  const base = path.basename(filePath, ext);
  let candidate = path.join(destDir, path.basename(filePath));
  let n = 2;
  while (fs.existsSync(candidate)) {
    candidate = path.join(destDir, `${base}-${n}${ext}`);
    n += 1;
  }
  return candidate;
}

// The full-colour icon for the window/dock. The renderer's AppMark uses
// src/renderer/icon.png, a transparent silhouette of it, as a CSS mask.
const dockIconPath = path.join(__dirname, '../renderer/icon-dock.png');

function createWindow() {
  // In dev (`electron .`), the Dock/app-switcher icon otherwise defaults to
  // Electron's own icon — packaged builds get this from electron-builder's
  // `mac.icon` instead, but that config has no effect on unpackaged runs.
  if (process.platform === 'darwin' && app.dock) {
    app.dock.setIcon(dockIconPath);
  }

  mainWindow = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 860,
    minHeight: 560,
    backgroundColor: '#131314',
    icon: dockIconPath,
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      // Throttle timers/rAF in tabs that aren't visible/focused — this is a
      // multi-tab browsing tool, not something that needs background tabs
      // doing full-rate work.
      backgroundThrottling: true,
      // No devtools (menu item or ⌥⌘I) in packaged builds.
      devTools: !app.isPackaged,
    },
  });
  // Fill the screen on launch (macOS "zoom" — menu bar and Dock stay visible).
  mainWindow.maximize();
  mainWindow.loadFile(path.join(__dirname, '../renderer/index.html'));
}

// The window may already be closed when background work reports back.
function sendFsEvent(event) {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('fs-event', event);
}

// Note saves run one at a time; quitting waits for them (see 'will-quit').
let noteQueue = Promise.resolve();
let pendingNoteSaves = 0;
function queueNoteSave(save) {
  pendingNoteSaves += 1;
  const result = noteQueue.then(save);
  noteQueue = result.catch(() => {}).then(() => { pendingNoteSaves -= 1; });
  return result;
}

// Session saves are written one at a time, skipping to the newest, and swapped
// into place so that session.json is never half-written.
let nextSession = null;
let sessionWrite = null;
function saveSession(session) {
  nextSession = session;
  if (!sessionWrite) sessionWrite = writeSessions().finally(() => { sessionWrite = null; });
  return sessionWrite;
}
async function writeSessions() {
  while (nextSession) {
    const json = JSON.stringify(nextSession);
    nextSession = null;
    try {
      await fs.promises.writeFile(`${sessionPath}.tmp`, json);
      await fs.promises.rename(`${sessionPath}.tmp`, sessionPath);
    } catch (err) {
      // Non-critical — worst case is losing tab restore on next launch.
      console.error('[session] save failed', err);
    }
  }
}

// Where files were last moved or copied to, so the destination picker opens
// there. Kept apart from session.json, which the renderer rewrites whole.
function readLastDestination() {
  try {
    return fs.readFileSync(lastDestPath, 'utf8') || undefined;
  } catch {
    return undefined;
  }
}
function saveLastDestination(destDir) {
  try {
    fs.writeFileSync(lastDestPath, destDir);
  } catch (err) {
    console.error('[last-destination] save failed', err);
  }
}

// `watchId` comes back on every event of this watch, so that the renderer can
// tell them from late ones of the folder it was showing before.
function startWatching(rootDir, watchId) {
  if (watcher) watcher.close();
  watchedRoot = rootDir;
  watcher = createWatcher({
    rootDir,
    database,
    onEvent: (event) => sendFsEvent({ ...event, watchId }),
  });
}


// ---- application menu ----
// The File menu mirrors the grid/viewer toolbar. The renderer owns the
// selection state, so it pushes a small `menuState` snapshot here
// ('set-menu-state', counts capped at what matters here) and we rebuild the
// menu with matching enabled flags;
// clicks go back as a 'menu-action' IPC message. Items show their shortcut
// via registerAccelerator:false — the renderer's own keydown handler stays
// the single place shortcuts are actually handled.
let menuState = { viewMode: 'grid', hasFolder: false, selection: 0, comparable: 0, compare: false, groups: 0 };

function buildAppMenu() {
  const m = menuState;
  const editable = m.viewMode !== 'sheet' && !m.compare;
  const hasSel = editable && m.selection > 0;
  const act = (id) => () => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('menu-action', id);
  };
  const item = (label, id, enabled, accelerator) => ({
    label,
    enabled,
    click: act(id),
    ...(accelerator ? { accelerator, registerAccelerator: false } : {}),
  });
  const template = [
    {
      label: 'Retriever',
      submenu: [
        { role: 'about' },
        { type: 'separator' },
        { role: 'services' },
        { type: 'separator' },
        { role: 'hide' },
        { role: 'hideOthers' },
        { role: 'unhide' },
        { type: 'separator' },
        { role: 'quit' },
      ],
    },
    {
      label: 'File',
      submenu: [
        item('Rotate Left', 'rotate-left', hasSel, '['),
        item('Rotate Right', 'rotate-right', hasSel, ']'),
        item('Save Rotation', 'save-rotation', hasSel, 'CmdOrCtrl+S'),
        { type: 'separator' },
        item('Rescan Folder', 'rescan', m.viewMode === 'grid' && m.hasFolder, 'CmdOrCtrl+Alt+R'),
        { type: 'separator' },
        item('Group Selection', 'group', editable && m.selection >= 2, 'CmdOrCtrl+G'),
        item('Expand All Groups', 'expand-all-groups', m.viewMode === 'grid' && m.groups > 0),
        item('Collapse All Groups', 'collapse-all-groups', m.viewMode === 'grid' && m.groups > 0),
        item('Compare', 'compare', editable && m.comparable >= 2, 'P'),
        {
          label: 'Tag',
          enabled: hasSel,
          submenu: [
            item('Select', 'tag:select', hasSel, '1'),
            item('Reject', 'tag:reject', hasSel, '2'),
            item('Maybe', 'tag:maybe', hasSel, '3'),
            item('Published', 'tag:published', hasSel, '4'),
            item('Longlist', 'tag:longlist', hasSel, '5'),
            item('Shortlist', 'tag:shortlist', hasSel, '6'),
            item('Finalist', 'tag:finalist', hasSel, '7'),
            { type: 'separator' },
            item('Clear Tags', 'tag:clear', hasSel, '0'),
          ],
        },
        { type: 'separator' },
        item('Add / Edit Note', 'edit-note', editable && m.selection === 1, 'N'),
        item('Rename…', 'rename', editable && m.selection === 1, 'CmdOrCtrl+R'),
        item('Clean Metadata…', 'clean-metadata', hasSel, 'CmdOrCtrl+Backspace'),
        item('Open in Editor', 'open-editor', editable && m.selection >= 1, 'O'),
        { type: 'separator' },
        { role: 'close' },
      ],
    },
    {
      // Trailing zero-width space: AppKit only auto-injects AutoFill / Emoji &
      // Symbols into a menu titled exactly "Edit", and looks identical on screen.
      label: 'Edit\u200B',
      submenu: [
        { role: 'undo' },
        { role: 'redo' },
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        { role: 'delete' },
        { role: 'selectAll' },
      ],
    },
    {
      label: 'View',
      submenu: [
        { role: 'reload' },
        { role: 'forceReload' },
        { type: 'separator' },
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
      ],
    },
    { role: 'windowMenu' },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

app.whenReady().then(() => {
  // Electron's auto-generated default menu hardcodes the "Electron" label
  // for the first (bold) item on unpackaged dev runs, ignoring
  // app.setName() — building our own template with the real name is the
  // only way to fix that outside a packaged build.
  if (process.platform === 'darwin') {
    // AppKit injects Start Dictation… and Emoji & Symbols into any menu titled
    // "Edit"; these per-app defaults tell it not to. Must be set before the
    // menu is built.
    systemPreferences.setUserDefault('NSDisabledDictationMenuItem', 'boolean', true);
    systemPreferences.setUserDefault('NSDisabledCharacterPaletteMenuItem', 'boolean', true);
    buildAppMenu();
  }
  database = db.openDb(app.getPath('userData'));
  sessionPath = path.join(app.getPath('userData'), 'session.json');
  lastDestPath = path.join(app.getPath('userData'), 'last-destination.txt');
  thumbnails.initThumbnailCache(app.getPath('userData'));
  createWindow();

  ipcMain.on('set-menu-state', (_event, next) => {
    if (Object.keys(next).every((k) => next[k] === menuState[k])) return;
    menuState = { ...menuState, ...next };
    if (process.platform === 'darwin') buildAppMenu();
  });

  ipcMain.handle('choose-folder', async () => {
    const result = await dialog.showOpenDialog(mainWindow, {
      properties: ['openDirectory'],
    });
    if (result.canceled || result.filePaths.length === 0) return null;
    return result.filePaths[0];
  });

  ipcMain.handle('watch-folder', (_event, { rootDir, watchId }) => startWatching(rootDir, watchId));

  // Gives a file exactly these tags (undo); resolves with the tags it now has.
  ipcMain.handle('restore-tags', async (_event, { filePath, tags }) => {
    const row = tags.length ? await ensureTracked(database, filePath) : db.getByPath(database, filePath);
    if (!row) return []; // untracked, so it has no tags to take away
    db.replaceTags(database, row.id, tags);
    return db.getTagsForFile(database, row.id);
  });

  // Tags a whole selection at once: `action` is 'set' (replacing any tag of the same kind),
  // 'remove' or 'clear'. Files can fail individually, e.g. when they vanished:
  // resolves with { done: [{ filePath, tags }], failed: [{ filePath, error }] }.
  ipcMain.handle('tag-files', async (_event, { filePaths, action, tagName }) => {
    const failed = [];
    const rows = await mapLimit(filePaths, MAX_TRACKING, async (filePath) => {
      try {
        return action === 'set' ? await ensureTracked(database, filePath) : db.getByPath(database, filePath);
      } catch (err) {
        failed.push({ filePath, error: err.message });
        return null;
      }
    });
    const failedPaths = new Set(failed.map((f) => f.filePath));
    const done = database.transaction(() => filePaths.flatMap((filePath, i) => {
      if (failedPaths.has(filePath)) return [];
      const row = rows[i];
      if (!row) return [{ filePath, tags: [] }]; // untracked, so it has no tags to take away
      if (action === 'set') db.setTag(database, row.id, tagName);
      else if (action === 'remove') db.removeTag(database, row.id, tagName);
      else db.clearTags(database, row.id);
      return [{ filePath, tags: db.getTagsForFile(database, row.id) }];
    }))();
    return { done, failed };
  });

  ipcMain.handle('get-tags', (_event, filePath) => {
    const row = db.getByPath(database, filePath);
    if (!row) return [];
    return db.getTagsForFile(database, row.id);
  });

  ipcMain.handle('get-lost-files', () => db.getLost(database));

  // Bulk tag lookup for renderer startup hydration — { path: [tagNames] }.
  ipcMain.handle('get-all-tags', () => db.getAllFileTags(database));

  const trackAll = async (filePaths) =>
    (await mapLimit(filePaths, MAX_TRACKING, (p) => ensureTracked(database, p))).map((row) => row.id);

  ipcMain.handle('create-group', async (_event, { name, filePaths }) =>
    db.createGroup(database, name, await trackAll(filePaths)));

  ipcMain.handle('delete-group', (_event, groupId) => db.deleteGroup(database, groupId));

  ipcMain.handle('add-to-group', async (_event, { groupId, filePaths, mergeIds }) => {
    db.addGroupMembers(database, groupId, await trackAll(filePaths), mergeIds);
  });

  ipcMain.handle('remove-from-group', (_event, { groupId, filePaths }) => {
    const ids = filePaths.map((p) => db.getByPath(database, p)).filter(Boolean).map((r) => r.id);
    db.removeGroupMembers(database, groupId, ids);
  });

  ipcMain.handle('get-all-groups', () => db.getAllGroups(database));

  // Bulk note lookup, like get-all-tags: { path: note }.
  ipcMain.handle('get-all-notes', () => db.getAllNotes(database));

  // Saves (or, with a blank body, deletes) a file's own note.
  ipcMain.handle('set-note', (_event, { filePath, body }) => queueNoteSave(async () => {
    const note = body.trim();
    const row = note ? await ensureTracked(database, filePath) : db.getByPath(database, filePath);
    if (row) db.setNote(database, row.id, note);
    sendFsEvent({ type: 'note', filePath, note });
    return note;
  }));

  // Preload runs sandboxed and can't require('os')/require('path') itself,
  // so the renderer asks main for these instead of reading them locally.
  ipcMain.handle('get-home-dir', () => os.homedir());

  ipcMain.handle('get-file-info', async (_event, filePath) => {
    try {
      const st = await fs.promises.stat(filePath);
      return { size: st.size, mtimeMs: st.mtimeMs };
    } catch {
      return null;
    }
  });

  // Displayed size of each image as { w, h } (null if unknown), in order.
  ipcMain.handle('get-dimensions', (_event, filePaths) => mapLimit(filePaths, 8, readDimensions));

  ipcMain.handle('reveal-in-finder', (_event, filePath) => {
    shell.showItemInFolder(filePath);
  });

  ipcMain.handle('open-privacy-settings', () => {
    shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_Files');
  });

  ipcMain.handle('open-folder', (_event, filePath) => {
    shell.openPath(path.dirname(filePath));
  });

  ipcMain.handle('duplicate-file', async (_event, filePath) => {
    const dir = path.dirname(filePath);
    const ext = path.extname(filePath);
    const base = path.basename(filePath, ext);
    let n = 2;
    let candidate = path.join(dir, `${base}-${n}${ext}`);
    while (fs.existsSync(candidate)) {
      n += 1;
      candidate = path.join(dir, `${base}-${n}${ext}`);
    }
    await fs.promises.copyFile(filePath, candidate);
    await copyRecord(filePath, candidate);
    return candidate;
  });

  // Tells the renderer what a file the app just put at filePath carries.
  function sendRecord(filePath) {
    const row = db.getByPath(database, filePath);
    sendFsEvent({ type: 'tags', filePath, tags: row ? db.getTagsForFile(database, row.id) : [] });
    sendFsEvent({ type: 'note', filePath, note: (row && row.note) || '' });
  }

  // A copy starts with its own copy of the original's tags and note.
  async function copyRecord(from, to) {
    db.copyFile(database, from, to, await statAsync(to));
    sendRecord(to);
  }

  // Forgets rows of files the app deleted.
  function purge(rows) {
    db.purge(database, rows);
    sendFsEvent({ type: 'groups' });
  }

  // Whether newPath only "exists" because the disk ignores case: it is the very
  // file being renamed.
  function isCaseRename(filePath, newPath) {
    if (filePath.toLowerCase() !== newPath.toLowerCase()) return false;
    const [a, b] = [fs.lstatSync(filePath), fs.lstatSync(newPath)];
    if (a.ino !== b.ino || a.dev !== b.dev) return false;
    // Listed under the new name too: a hard link, on a disk that heeds case.
    return !fs.readdirSync(path.dirname(newPath)).includes(path.basename(newPath));
  }

  // Renames a file or folder on disk and takes its records along.
  ipcMain.handle('rename-file', async (_event, { filePath, newName }) => {
    const newPath = path.join(path.dirname(filePath), newName);
    if (fs.existsSync(newPath) && !isCaseRename(filePath, newPath)) {
      throw new Error(`${newName} already exists in this folder`);
    }
    const rows = db.getRowsAt(database, filePath);
    await fs.promises.rename(filePath, newPath);
    db.relocate(database, rows, filePath, newPath);
    for (const row of rows) sendRecord(newPath + row.path.slice(filePath.length));
    sendFsEvent({ type: 'groups' });
    return newPath;
  });

  // Moves to the OS trash rather than unlinking outright, so a folder (or
  // file) deleted from the tree view is recoverable the same way Finder's
  // delete is.
  ipcMain.handle('trash-path', async (_event, targetPath) => {
    const rows = db.getRowsAt(database, targetPath);
    await shell.trashItem(targetPath);
    purge(rows);
  });

  ipcMain.handle('choose-destination-folder', async () => {
    const result = await dialog.showOpenDialog(mainWindow, {
      properties: ['openDirectory', 'createDirectory'],
      defaultPath: readLastDestination(),
    });
    if (result.canceled || result.filePaths.length === 0) return null;
    return result.filePaths[0];
  });

  // Which of these files would collide with something already in destDir.
  // A move onto a file's own folder is a no-op, not a conflict; a copy there
  // just makes a numbered duplicate (see transferFiles), so neither is listed.
  ipcMain.handle('find-transfer-conflicts', async (_event, { filePaths, destDir }) => {
    const targetOf = (p) => path.join(destDir, path.basename(p));
    const moving = filePaths.filter((p) => path.dirname(p) !== destDir);
    const free = new Set(await missingPaths(moving.map(targetOf)));
    return moving.filter((p) => !free.has(targetOf(p)));
  });

  // `resolutions` maps a source path to 'replace' | 'skip' | 'keep' for files
  // that collide at the destination (see find-transfer-conflicts); anything
  // unlisted is kept alongside under a unique name. 'replace' sends the
  // existing file to the Trash rather than overwriting, so it's recoverable.
  // One file failing doesn't abort the rest — failures are reported back.
  async function transferFiles(mode, filePaths, destDir, resolutions = {}) {
    const result = { done: [], sources: [], replaced: 0, renamed: 0, skipped: 0, failed: [] };
    const departures = new Map(); // moved row id -> the path it left
    for (const filePath of filePaths) {
      const sameDir = path.dirname(filePath) === destDir;
      if (sameDir && mode === 'move') continue; // already there
      const target = path.join(destDir, path.basename(filePath));
      const action = sameDir ? undefined : resolutions[filePath];
      try {
        if (action === 'skip' && fs.existsSync(target)) { result.skipped += 1; continue; }
        // Never trash a directory that merely shares the file's name.
        const replacing = action === 'replace' && fs.existsSync(target) && fs.statSync(target).isFile();
        if (replacing) {
          const replaced = db.getRowsAt(database, target);
          await shell.trashItem(target);
          purge(replaced);
        }
        const dest = replacing ? target : uniqueDestPath(destDir, filePath);
        if (mode === 'copy') {
          await fs.promises.copyFile(filePath, dest);
          await copyRecord(filePath, dest);
        } else {
          const rows = db.getRowsAt(database, filePath);
          try {
            await fs.promises.rename(filePath, dest);
          } catch (err) {
            if (err.code !== 'EXDEV') throw err; // cross-device: rename() can't do it, fall back to copy+delete
            await fs.promises.copyFile(filePath, dest);
            await fs.promises.unlink(filePath);
          }
          db.relocate(database, rows, filePath, dest);
          for (const row of rows) departures.set(row.id, filePath);
          sendFsEvent({ type: 'tags', filePath, tags: [] });
          sendRecord(dest);
        }
        result.done.push(dest);
        result.sources.push(filePath);
        if (replacing) result.replaced += 1;
        else if (dest !== target) result.renamed += 1;
      } catch (err) {
        result.failed.push({ filePath, error: err.message });
      }
    }
    // Settled together, so that a group moved whole stays grouped.
    if (departures.size) {
      db.settleGroups(database, departures);
      sendFsEvent({ type: 'groups' });
    }
    if (result.done.length) saveLastDestination(destDir);
    return result;
  }

  ipcMain.handle('move-files', (_event, { filePaths, destDir, resolutions }) => transferFiles('move', filePaths, destDir, resolutions));
  ipcMain.handle('copy-files', (_event, { filePaths, destDir, resolutions }) => transferFiles('copy', filePaths, destDir, resolutions));

  // Rewrites JPEG/PNG files in place with the selected metadata categories
  // removed (see metadata.js). Other formats come back `skipped: true`. With
  // `options.keepCopy`, the original is first copied to an `_originals/`
  // folder beside the file (never overwriting an existing backup).
  ipcMain.handle('strip-metadata', async (_event, { filePaths, options }) => {
    const results = [];
    for (const filePath of filePaths) {
      const ext = path.extname(filePath);
      const buf = await fs.promises.readFile(filePath);
      const stripped = stripBuffer(buf, ext, options);
      if (stripped === null) {
        results.push({ filePath, skipped: true });
        continue;
      }
      if (options.keepCopy) {
        const originalsDir = path.join(path.dirname(filePath), '_originals');
        await fs.promises.mkdir(originalsDir, { recursive: true });
        const backupPath = path.join(originalsDir, path.basename(filePath));
        if (!fs.existsSync(backupPath)) {
          await fs.promises.copyFile(filePath, backupPath);
          await copyRecord(filePath, backupPath);
        }
      }
      await fs.promises.writeFile(filePath, stripped);
      await rehash(filePath);
      results.push({ filePath, skipped: false });
    }
    return results;
  });

  // Identity is the content hash, so after the app rewrites a file its tracked
  // row must follow the new bytes, or tags, groups and notes come loose. Resolves with the file's new mtime.
  async function rehash(filePath) {
    let mtimeMs;
    try {
      let size;
      ({ size, mtimeMs } = await statAsync(filePath));
      const row = db.getByPath(database, filePath);
      if (row) db.updateContent(database, row.id, await hashFile(filePath), size, mtimeMs);
    } catch (err) {
      console.error('[rehash] failed for', filePath, err);
    }
    return mtimeMs;
  }

  // Writes pending rotations to disk losslessly (see rotate-worker.js).
  ipcMain.handle('rotate-files', async (_event, items) => {
    const results = await rotateFiles(items);
    await mapLimit(results.filter((r) => r.ok), 4, async (r) => { r.mtimeMs = await rehash(r.filePath); });
    return results;
  });

  // Opens the files in Affinity Photo if it's installed; otherwise falls
  // back to the OS-default handler for each file type. There's no in-app
  // preferences store yet to pin a different specific app.
  ipcMain.handle('open-in-external-editor', async (_event, filePaths) => {
    if (fs.existsSync(EXTERNAL_EDITOR_APP)) {
      try {
        await new Promise((resolve, reject) => {
          execFile('open', ['-a', EXTERNAL_EDITOR_APP, ...filePaths], (err) => (err ? reject(err) : resolve()));
        });
        return;
      } catch {
        // Fall through to the OS default handler below.
      }
    }
    const errors = [];
    for (const filePath of filePaths) {
      const err = await shell.openPath(filePath);
      if (err) errors.push(err);
    }
    if (errors.length) throw new Error(errors[0]);
  });

  // Backs the "folder has no photos" empty state's note about files
  // Retriever doesn't read (raw/video/document siblings) — a plain
  // extension count over the folder's direct, non-image files, independent
  // of the image-only fs watcher. The exclude set mirrors the watcher's
  // IMAGE_EXTENSIONS (watcher.js).
  const NON_IMAGE_NOTE_EXCLUDE = new Set(['.png', '.jpg', '.jpeg', '.webp', '.tif', '.tiff']);
  ipcMain.handle('list-other-files', async (_event, dir) => {
    try {
      const entries = await fs.promises.readdir(dir, { withFileTypes: true });
      const counts = {};
      for (const e of entries) {
        if (!e.isFile()) continue;
        const ext = path.extname(e.name).toLowerCase();
        if (!ext || NON_IMAGE_NOTE_EXCLUDE.has(ext)) continue;
        counts[ext] = (counts[ext] || 0) + 1;
      }
      return Object.entries(counts).map(([ext, count]) => ({ ext, count })).sort((a, b) => b.count - a.count);
    } catch {
      return [];
    }
  });

  // Lists a directory's immediate (non-hidden) subdirectories, independent of
  // the image-only fs watcher — used to drive the folder tree's expand
  // affordance and the grid's subfolder tiles, which need to reflect real
  // filesystem structure even where there are no (tracked) images.
  ipcMain.handle('list-subfolders', async (_event, dir) => {
    try {
      const entries = await fs.promises.readdir(dir, { withFileTypes: true });
      return entries
        .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
        .map((e) => ({ name: e.name, path: path.join(dir, e.name) }))
        .sort((a, b) => a.name.localeCompare(b.name));
    } catch {
      return [];
    }
  });

  // Chromium's <img> can't decode TIFF at all, and neither can Electron's
  // nativeImage (verified: it returns an empty image even for a
  // sips-produced, well-formed TIFF) — so those files need a pre-rendered
  // preview. Shelling out to macOS's built-in `sips` converts (and, via
  // -Z, downsamples) to PNG in one call, with no new dependency. Everything
  // else still loads straight from disk via file:// (see fileUrl in app.js).
  // Runs on the thumbnail worker pool (spawning `sips` from Electron's main
  // process fails with EBADF, and a sync spawn here would block all IPC).
  ipcMain.handle('get-image-preview', (_event, filePath) => thumbnails.getPreviewDataUrl(filePath, PREVIEW_MAX_DIMENSION));

  // Small, downscaled, disk-cached thumbnail for grid tiles — see
  // thumbnails.js. Distinct from get-image-preview above, which produces a
  // much larger (2000px) fit-to-width preview for the full viewer/TIFFs.
  ipcMain.handle('get-thumbnail', (_event, filePath) => thumbnails.getThumbnailPath(filePath));

  // Contact sheet export: draws the selected files directly onto PDF pages
  // with pdfkit, rather than laying them out as HTML and printing that
  // through a hidden BrowserWindow's printToPDF. That approach hung
  // indefinitely on real hardware even with just 3 images and no amount of
  // window-visibility tweaking (show/opacity/off-screen positioning) fixed
  // it — see git history — which points at a Chromium/macOS-level issue
  // with printToPDF on invisible windows, not anything specific to this
  // app's content. A contact sheet's layout (a fixed grid of images plus a
  // one-line caption per cell) has no real need for a browser layout
  // engine, so this sidesteps that whole failure class.
  ipcMain.handle('export-contact-sheet', async (_event, payload) => {
    const { pages, pageWidthIn, pageHeightIn, bg, cols, rows, caption, destDir, filenameStem } = payload;
    const marginPt = 0.4 * 72;
    const gapPt = 0.08 * 72;
    const pageWidthPt = pageWidthIn * 72;
    const pageHeightPt = pageHeightIn * 72;

    const sendProgress = (progress) => {
      if (!mainWindow.isDestroyed()) mainWindow.webContents.send('export-contact-sheet-progress', progress);
    };

    const capGapPt = 2;
    const capLineHeightPt = caption.on ? caption.size * 1.2 : 0;
    const cellWPt = (pageWidthPt - 2 * marginPt - (cols - 1) * gapPt) / cols;
    const cellHPt = (pageHeightPt - 2 * marginPt - (rows - 1) * gapPt) / rows;
    const thumbHPt = cellHPt - (caption.on ? capLineHeightPt + capGapPt : 0);

    // Reuse the grid's disk-cached thumbnail pipeline (thumbnails.js) rather
    // than decoding every full-resolution original, but at a resolution
    // sized for this sheet's actual print size instead of the grid's fixed
    // 440px tile cap — that cap was tuned for on-screen browsing, and now
    // that export doesn't need to stay fast at all costs there's no reason
    // to print, say, a 2in cell from a 440px source. Target 300ppi at the
    // cell's longer edge (whichever the image ends up bound by after
    // fit-to-box), capped at 2400px so a huge custom page size can't demand
    // an unreasonable decode. Below the grid's own cap this just reuses the
    // existing 440px cache entry — no extra work for small/dense grids.
    // Falls back to the original path if a thumbnail can't be generated
    // (getThumbnailPath resolves null rather than rejecting) so a file that
    // can't be thumbnailed still shows up instead of silently vanishing.
    const exportMaxDimension = Math.min(2400, Math.max(
      thumbnails.THUMB_MAX_DIMENSION,
      Math.round((Math.max(cellWPt, thumbHPt) / 72) * 300),
    ));
    const exportQuality = exportMaxDimension > thumbnails.THUMB_MAX_DIMENSION ? 'best' : 'normal';
    const uniquePaths = [...new Set(pages.flat().map((it) => it.path))];
    const thumbByPath = new Map();
    let resolved = 0;
    sendProgress({ stage: 'images', loaded: 0, total: uniquePaths.length });
    await Promise.all(uniquePaths.map(async (p) => {
      const thumb = await thumbnails.getThumbnailPath(p, { maxDimension: exportMaxDimension, quality: exportQuality, background: true });
      thumbByPath.set(p, thumb || p);
      resolved += 1;
      sendProgress({ stage: 'images', loaded: resolved, total: uniquePaths.length });
    }));

    const defaultName = (filenameStem || 'contact_sheet').replace(/[/\\]/g, '_') + '.pdf';
    const { canceled, filePath: chosenPath } = await dialog.showSaveDialog(mainWindow, {
      title: 'Export contact sheet',
      defaultPath: path.join(destDir, defaultName),
      filters: [{ name: 'PDF', extensions: ['pdf'] }],
    });
    if (canceled || !chosenPath) return { canceled: true };

    try {
      sendProgress({ stage: 'rendering' });

      // pdfkit has no built-in text-overflow ellipsis (the CSS version this
      // replaces relied on `text-overflow: ellipsis`) — binary-search the
      // longest prefix that still fits cellWPt, matching that clipped look.
      const truncateToWidth = (doc, text, maxWidth) => {
        if (doc.widthOfString(text) <= maxWidth) return text;
        let lo = 0, hi = text.length;
        while (lo < hi) {
          const mid = Math.ceil((lo + hi) / 2);
          if (doc.widthOfString(text.slice(0, mid) + '…') <= maxWidth) lo = mid; else hi = mid - 1;
        }
        return lo > 0 ? text.slice(0, lo) + '…' : '…';
      };

      await new Promise((resolvePdf, rejectPdf) => {
        const doc = new PDFDocument({ size: [pageWidthPt, pageHeightPt], margin: 0, autoFirstPage: false });
        const stream = fs.createWriteStream(chosenPath);
        stream.on('finish', resolvePdf);
        stream.on('error', rejectPdf);
        doc.on('error', rejectPdf);
        doc.pipe(stream);
        if (caption.on) doc.font('Courier');

        for (const items of pages) {
          doc.addPage({ size: [pageWidthPt, pageHeightPt], margin: 0 });
          try { doc.rect(0, 0, pageWidthPt, pageHeightPt).fill(bg); } catch { /* unparseable custom bg color — leave page white */ }
          items.forEach((it, i) => {
            const cellX = marginPt + (i % cols) * (cellWPt + gapPt);
            const cellY = marginPt + Math.floor(i / cols) * (cellHPt + gapPt);
            const src = thumbByPath.get(it.path);
            try {
              doc.image(src, cellX, cellY, { fit: [cellWPt, thumbHPt], align: 'center', valign: 'center' });
            } catch {
              // Unreadable/unsupported image for pdfkit — leave the cell blank rather than aborting the whole export.
            }
            if (caption.on) {
              const name = path.basename(it.path, path.extname(it.path));
              doc.fontSize(caption.size);
              try { doc.fillColor(caption.color); } catch { doc.fillColor('#888'); }
              doc.text(truncateToWidth(doc, name, cellWPt), cellX, cellY + thumbHPt + capGapPt, { width: cellWPt, align: 'center', lineBreak: false });
            }
          });
        }
        doc.end();
      });

      sendProgress({ stage: 'writing' });
      sendProgress({ stage: 'done' });
      return { path: chosenPath, pages: pages.length };
    } catch (err) {
      console.error('[export-contact-sheet] failed', err);
      sendProgress({ stage: 'error' });
      throw err;
    }
  });

  // Remembers open tabs (root folder + current subfolder) across relaunches
  // and, since only one folder is ever actually watched at a time (see
  // startWatching), is also what a live tab switch reads back from to
  // restore where that tab was browsing.
  ipcMain.handle('load-session', async () => {
    try {
      return JSON.parse(await fs.promises.readFile(sessionPath, 'utf8'));
    } catch {
      return null;
    }
  });
  ipcMain.handle('save-session', (_event, session) => saveSession(session));
});

// A note typed right up to ⌘Q is sent as the window closes, and so is the
// session; let them reach the disk.
app.on('will-quit', (event) => {
  if (!pendingNoteSaves && !sessionWrite) return;
  event.preventDefault();
  Promise.all([noteQueue, sessionWrite]).then(() => app.quit());
});

app.on('window-all-closed', () => {
  if (watcher) watcher.close();
  thumbnails.shutdownThumbnailWorkers();
  if (process.platform !== 'darwin') app.quit();
});
