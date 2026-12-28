const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');

// The DB only ever holds rows for files the user has actually tagged or
// grouped. Untagged files are never inserted, so this stays small no matter
// how large the on-disk library is.
const SCHEMA = `
CREATE TABLE IF NOT EXISTS files (
  id         INTEGER PRIMARY KEY,
  hash       TEXT NOT NULL,        -- shared by identical copies, each with its own row
  path       TEXT UNIQUE,          -- NULL when the file is currently missing (deleted or mid-move)
  size       INTEGER NOT NULL,
  mtime_ms   INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  lost_at    INTEGER               -- set when path goes NULL, cleared when re-matched
);

CREATE TABLE IF NOT EXISTS tags (
  id   INTEGER PRIMARY KEY,
  name TEXT UNIQUE NOT NULL
);

CREATE TABLE IF NOT EXISTS file_tags (
  file_id INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
  tag_id  INTEGER NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
  PRIMARY KEY (file_id, tag_id)
);

CREATE TABLE IF NOT EXISTS groups (
  id   INTEGER PRIMARY KEY,
  name TEXT
);

CREATE TABLE IF NOT EXISTS group_members (
  group_id INTEGER NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
  file_id  INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  PRIMARY KEY (group_id, file_id)
);

-- Image notes (see notes.js). AUTOINCREMENT: the renderer caches by id.
CREATE TABLE IF NOT EXISTS notes (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  body       TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS note_hashes (
  hash    TEXT PRIMARY KEY,
  note_id INTEGER NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
  size    INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS note_paths (
  path     TEXT PRIMARY KEY,
  note_id  INTEGER NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
  size     INTEGER NOT NULL,
  mtime_ms INTEGER NOT NULL
);

-- Hashes of files that merely share a noted image's size, so that each scan
-- doesn't have to read them again.
CREATE TABLE IF NOT EXISTS note_checks (
  path     TEXT PRIMARY KEY,
  hash     TEXT NOT NULL,
  size     INTEGER NOT NULL,
  mtime_ms INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_note_hashes_size ON note_hashes(size);
CREATE INDEX IF NOT EXISTS idx_files_hash ON files(hash);
-- (path, size) lets getLostBySize skip lost rows of other sizes. The planner
-- prefers any index on path alone, so the one it replaces has to go.
DROP INDEX IF EXISTS idx_files_path;
CREATE INDEX IF NOT EXISTS idx_files_path_size ON files(path, size);
`;

// Catalogs from before copies had rows of their own declare hash UNIQUE, which
// SQLite can only drop by rebuilding the table. SCHEMA restores the indexes.
function allowSharedHashes(db) {
  const table = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'files'").get();
  if (!table || !/hash\s+TEXT UNIQUE/.test(table.sql)) return;
  db.pragma('foreign_keys = OFF'); // or dropping the table cascades to tags and groups
  db.transaction(() => {
    db.exec(table.sql.replace(/CREATE TABLE "?files"?/, 'CREATE TABLE files_new').replace(/(hash\s+TEXT) UNIQUE/, '$1'));
    db.exec('INSERT INTO files_new SELECT * FROM files; DROP TABLE files; ALTER TABLE files_new RENAME TO files');
  })();
}

// Opens (creating if needed) retriever.sqlite3 in userDataDir with WAL and
// foreign keys on, and applies SCHEMA. Returns the better-sqlite3 handle that
// every query below takes as its first argument.
function openDb(userDataDir) {
  const dbPath = path.join(userDataDir, 'retriever.sqlite3');
  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  allowSharedHashes(db);
  db.pragma('foreign_keys = ON');
  db.exec(SCHEMA);
  return db;
}

// --- queries -----------------------------------------------------------

// Row for a currently-present file at filePath, or undefined if untracked.
function getByPath(db, filePath) {
  return db.prepare('SELECT * FROM files WHERE path = ?').get(filePath);
}

function getById(db, id) {
  return db.prepare('SELECT * FROM files WHERE id = ?').get(id);
}

// Rows for a content hash, present or lost, lost ones first.
function getAllByHash(db, hash) {
  return db.prepare('SELECT * FROM files WHERE hash = ? ORDER BY path IS NOT NULL, id').all(hash);
}

// Same as getLost() filtered to one size, in SQL — called once per file the
// watcher sees, so it can't afford to load and filter every lost row in JS.
const lostBySizeStmts = new WeakMap();
function getLostBySize(db, size) {
  let stmt = lostBySizeStmts.get(db);
  if (!stmt) {
    stmt = db.prepare('SELECT * FROM files WHERE path IS NULL AND size = ?');
    lostBySizeStmts.set(db, stmt);
  }
  return stmt.all(size);
}

// Present tracked rows whose path starts with prefix (a root dir + '/').
// The length is SQLite's own: JS counts an emoji as two characters.
function getTrackedUnder(db, prefix) {
  return db
    .prepare("SELECT id, path FROM files WHERE path IS NOT NULL AND substr(path, 1, length(@prefix)) = @prefix")
    .all({ prefix });
}

// Every tracked file whose path is currently NULL (missing from disk).
function getLost(db) {
  return db.prepare('SELECT * FROM files WHERE path IS NULL').all();
}

// Starts tracking a file (called only via ensureTracked in watcher.js).
// Returns the new row.
function insertFile(db, { hash, filePath, size, mtimeMs }) {
  const now = Date.now();
  const info = db
    .prepare(
      `INSERT INTO files (hash, path, size, mtime_ms, created_at)
       VALUES (@hash, @filePath, @size, @mtimeMs, @now)`
    )
    .run({ hash, filePath, size, mtimeMs, now });
  return getById(db, info.lastInsertRowid);
}

// Marks the row at filePath as lost: path -> NULL, lost_at -> now. The row
// (and its tags/group membership) is kept so a later move can re-attach it.
function markLost(db, filePath) {
  db.prepare('UPDATE files SET path = NULL, lost_at = ? WHERE path = ?').run(
    Date.now(),
    filePath
  );
}

// Points the row at newPath and clears its lost state.
function reattachPath(db, id, newPath, mtimeMs) {
  db.prepare(
    'UPDATE files SET path = ?, mtime_ms = ?, lost_at = NULL WHERE id = ?'
  ).run(newPath, mtimeMs, id);
}

// Gives the copy at `to` the tags of the file at `from`, in a row of its own so
// that it joins no group. Returns the tags, none if the original has none.
function copyTags(db, from, to, { size, mtimeMs }) {
  const source = getByPath(db, from);
  const tags = source ? getTagsForFile(db, source.id) : [];
  db.transaction(() => {
    markLost(db, to); // a replaced or deleted file's leftover row
    if (!tags.length) return;
    const row = insertFile(db, { hash: source.hash, filePath: to, size, mtimeMs });
    for (const name of tags) addTag(db, row.id, name);
  })();
  return tags;
}

// Follows a file moved to another folder: its row (and tags) goes along, but
// it leaves its group. Returns the tags.
function moveToFolder(db, from, to) {
  return db.transaction(() => {
    markLost(db, to); // a replaced or deleted file's leftover row
    const row = getByPath(db, from);
    if (!row) return [];
    db.prepare('UPDATE files SET path = ? WHERE id = ?').run(to, row.id);
    db.prepare('DELETE FROM group_members WHERE file_id = ?').run(row.id);
    db.prepare('DELETE FROM groups WHERE id NOT IN (SELECT group_id FROM group_members)').run();
    return getTagsForFile(db, row.id);
  })();
}

// Records new content for a tracked file after it was rewritten in place
// (e.g. rotated): the hash is the identity, so it must follow the bytes.
function updateContent(db, fileId, hash, size, mtimeMs) {
  db.prepare('UPDATE files SET hash = ?, size = ?, mtime_ms = ? WHERE id = ?').run(hash, size, mtimeMs, fileId);
}

// Hard-deletes a row; tags and group memberships cascade.
function deleteFile(db, fileId) {
  db.prepare('DELETE FROM files WHERE id = ?').run(fileId);
}

// Creates the tag name if new and attaches it to the file (idempotent).
function addTag(db, fileId, tagName) {
  db.prepare('INSERT OR IGNORE INTO tags (name) VALUES (?)').run(tagName);
  const tag = db.prepare('SELECT id FROM tags WHERE name = ?').get(tagName);
  db.prepare(
    'INSERT OR IGNORE INTO file_tags (file_id, tag_id) VALUES (?, ?)'
  ).run(fileId, tag.id);
}

// A file holds at most one stackable tag and at most one other (select, reject,
// maybe). Attaches tagName, replacing the file's tag of the same kind.
const STACKABLE_TAGS = ['published', 'longlist', 'shortlist', 'finalist'];

function setTag(db, fileId, tagName) {
  const stackable = STACKABLE_TAGS.includes(tagName);
  db.transaction(() => {
    for (const name of getTagsForFile(db, fileId)) {
      if (STACKABLE_TAGS.includes(name) === stackable) removeTag(db, fileId, name);
    }
    addTag(db, fileId, tagName);
  })();
}

function removeTag(db, fileId, tagName) {
  db.prepare(
    'DELETE FROM file_tags WHERE file_id = ? AND tag_id = (SELECT id FROM tags WHERE name = ?)'
  ).run(fileId, tagName);
}

// Detaches every tag from the file (the tag names themselves are kept).
function clearTags(db, fileId) {
  db.prepare('DELETE FROM file_tags WHERE file_id = ?').run(fileId);
}

// Makes tagNames the file's exact set of tags, whatever it had before.
function replaceTags(db, fileId, tagNames) {
  db.transaction(() => {
    clearTags(db, fileId);
    for (const name of tagNames) addTag(db, fileId, name);
  })();
}

function getTagsForFile(db, fileId) {
  return db
    .prepare(
      `SELECT tags.name FROM tags
       JOIN file_tags ON file_tags.tag_id = tags.id
       WHERE file_tags.file_id = ?`
    )
    .all(fileId)
    .map((r) => r.name);
}

// Every currently-present tracked file and its tags, as { path: [names] }.
// One query so the renderer can hydrate tags on startup without a per-file
// IPC round-trip (see the renderer performance guardrails in CLAUDE.md).
function getAllFileTags(db) {
  const rows = db
    .prepare(
      `SELECT files.path AS path, tags.name AS name
       FROM file_tags
       JOIN files ON files.id = file_tags.file_id
       JOIN tags  ON tags.id  = file_tags.tag_id
       WHERE files.path IS NOT NULL`
    )
    .all();
  const map = {};
  for (const r of rows) (map[r.path] || (map[r.path] = [])).push(r.name);
  return map;
}

// Creates a group with fileIds as members in the given order (position =
// index). Returns the new group id.
function createGroup(db, name, fileIds) {
  const tx = db.transaction(() => {
    const id = db.prepare('INSERT INTO groups (name) VALUES (?)').run(name).lastInsertRowid;
    const ins = db.prepare('INSERT OR IGNORE INTO group_members (group_id, file_id, position) VALUES (?, ?, ?)');
    fileIds.forEach((fid, i) => ins.run(id, fid, i));
    return Number(id);
  });
  return tx();
}

function deleteGroup(db, groupId) {
  db.prepare('DELETE FROM groups WHERE id = ?').run(groupId);
}

// Appends the members of the groups in mergeIds (which are then deleted) and
// fileIds after the group's current last position; files already in the group
// are ignored. Merging by row keeps members that are currently lost.
function addGroupMembers(db, groupId, fileIds, mergeIds = []) {
  const membersOf = db.prepare('SELECT file_id AS id FROM group_members WHERE group_id = ? ORDER BY position');
  db.transaction(() => {
    const merged = mergeIds.flatMap((gid) => membersOf.all(gid).map((m) => m.id));
    let pos = db.prepare('SELECT COALESCE(MAX(position), -1) + 1 AS n FROM group_members WHERE group_id = ?').get(groupId).n;
    const ins = db.prepare('INSERT OR IGNORE INTO group_members (group_id, file_id, position) VALUES (?, ?, ?)');
    for (const fid of [...merged, ...fileIds]) pos += ins.run(groupId, fid, pos).changes;
    for (const gid of mergeIds) deleteGroup(db, gid);
  })();
}

function removeGroupMembers(db, groupId, fileIds) {
  const del = db.prepare('DELETE FROM group_members WHERE group_id = ? AND file_id = ?');
  for (const fid of fileIds) del.run(groupId, fid);
}

// Takes files that left their folder out of their groups, then discards any of
// those groups with fewer than two files on hand. `departures` maps file id ->
// the path it left; a file that is back in that folder (renamed) stays. So does
// a group whose members are all missing, or whose folder was itself renamed.
// Only group rows are deleted. Returns whether anything changed.
function settleGroups(db, departures) {
  const membersOf = db.prepare(
    `SELECT files.id AS id, files.path AS path FROM group_members
     JOIN files ON files.id = group_members.file_id WHERE group_id = ?`
  );
  const tx = db.transaction(() => {
    let changed = false;
    for (const { id } of db.prepare('SELECT id FROM groups').all()) {
      const departed = [];
      const destinations = new Set();
      const origins = new Set();
      let stayed = 0;
      for (const m of membersOf.all(id)) {
        const from = departures.get(m.id);
        const to = m.path && path.dirname(m.path);
        // Ignoring case, so that a case-only folder rename isn't a departure.
        if (from && (!to || to.toLowerCase() !== path.dirname(from).toLowerCase())) {
          origins.add(path.dirname(from));
          departed.push(m.id);
          destinations.add(to);
        } else if (m.path) {
          stayed += 1;
        }
      }
      if (!departed.length) continue;
      const [to] = destinations;
      if (!stayed && destinations.size === 1 && (!to || ![...origins].some((dir) => fs.existsSync(dir)))) continue;
      removeGroupMembers(db, id, departed);
      if (membersOf.all(id).filter((m) => m.path).length < 2) deleteGroup(db, id);
      changed = true;
    }
    return changed;
  });
  return tx();
}

// Every group with its currently-present members, as
// [{ id, name, memberPaths, keyPath }]. Lost members (path NULL) are kept in
// the table but omitted here; the first present member is the cover.
function getAllGroups(db) {
  // A group left with a single file is discarded (the file itself is kept).
  db.prepare(
    `DELETE FROM groups WHERE id IN (
       SELECT group_id FROM group_members JOIN files ON files.id = group_members.file_id
       GROUP BY group_id HAVING COUNT(files.path) = 1)`
  ).run();
  const rows = db
    .prepare(
      `SELECT groups.id AS id, groups.name AS name, files.path AS path
       FROM groups
       JOIN group_members ON group_members.group_id = groups.id
       JOIN files ON files.id = group_members.file_id
       WHERE files.path IS NOT NULL
       ORDER BY groups.id, group_members.position`
    )
    .all();
  const map = new Map();
  for (const r of rows) {
    if (!map.has(r.id)) map.set(r.id, { id: r.id, name: r.name, memberPaths: [], keyPath: r.path });
    map.get(r.id).memberPaths.push(r.path);
  }
  return [...map.values()];
}

module.exports = {
  createGroup,
  deleteGroup,
  addGroupMembers,
  removeGroupMembers,
  getAllGroups,
  settleGroups,
  openDb,
  getByPath,
  getById,
  getAllByHash,
  copyTags,
  moveToFolder,
  getLost,
  getLostBySize,
  getTrackedUnder,
  insertFile,
  markLost,
  reattachPath,
  updateContent,
  deleteFile,
  addTag,
  setTag,
  removeTag,
  clearTags,
  replaceTags,
  getTagsForFile,
  getAllFileTags,
};
