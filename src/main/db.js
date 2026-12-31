const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');

// The DB only ever holds rows for files the user has tagged, grouped or noted,
// and copies of them. Other files are never inserted, so this stays small no matter
// how large the on-disk library is.
const SCHEMA = `
CREATE TABLE IF NOT EXISTS files (
  id         INTEGER PRIMARY KEY,
  hash       TEXT NOT NULL,        -- shared by identical copies, each with its own row
  path       TEXT UNIQUE,          -- NULL when the file is currently missing (deleted or mid-move)
  size       INTEGER NOT NULL,
  mtime_ms   INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  lost_at    INTEGER,              -- set when path goes NULL, cleared when re-matched
  lost_path  TEXT,                 -- where it was; tells identical lost files apart
  note       TEXT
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

-- Hashes of untracked files that merely share a tracked file's size, so that
-- each scan doesn't have to read them again. ctime changes on every write or
-- rename, so a stale entry never matches.
CREATE TABLE IF NOT EXISTS hash_checks (
  path     TEXT PRIMARY KEY,
  hash     TEXT NOT NULL,
  size     INTEGER NOT NULL,
  ctime_ms INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_files_hash ON files(hash);
-- (path, size) serves lookups by path, alone or with size. The planner
-- prefers any index on path alone, so the one it replaces has to go.
DROP INDEX IF EXISTS idx_files_path;
CREATE INDEX IF NOT EXISTS idx_files_path_size ON files(path, size);
CREATE INDEX IF NOT EXISTS idx_files_size ON files(size);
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

// Catalogs from before every file had its own note keyed notes by content.
// Each known location gets the note on its own row. The old catalog is saved
// next to the new one first.
function migrateNotes(db, dbPath) {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'note_paths'").get()) return;
  const backup = `${dbPath}.before-per-file-notes`;
  if (!fs.existsSync(backup)) db.prepare('VACUUM INTO ?').run(backup);
  db.transaction(() => {
    // Tracked copies that shared a note through their content.
    db.exec(`UPDATE files SET note = (SELECT body FROM notes JOIN note_hashes ON note_hashes.note_id = notes.id
                                      WHERE note_hashes.hash = files.hash)`);
    const hashOf = db.prepare('SELECT hash, size FROM note_hashes WHERE note_id = ? ORDER BY size = ? DESC, rowid DESC');
    // mtime 0 makes the next scan hash the file again, as the old catalog
    // doesn't say which of a note's hashes is at this path.
    const insert = db.prepare(
      `INSERT INTO files (hash, path, size, mtime_ms, created_at, lost_at, note)
       VALUES (?, ?, ?, 0, ?, ?, ?)`
    );
    const located = db.prepare(
      'SELECT note_paths.*, notes.body FROM note_paths JOIN notes ON notes.id = note_paths.note_id'
    ).all();
    for (const { path: filePath, note_id: noteId, size, body } of located) {
      const row = getByPath(db, filePath);
      const known = hashOf.get(noteId, size);
      if (row) db.prepare('UPDATE files SET note = ? WHERE id = ?').run(body, row.id);
      else if (known) insert.run(known.hash, filePath, size, Date.now(), null, body);
    }
    // A note with no location left waits, as a lost row, for its image.
    const orphans = db.prepare('SELECT id, body FROM notes WHERE id NOT IN (SELECT note_id FROM note_paths)').all();
    for (const { id, body } of orphans) {
      const known = hashOf.get(id, 0);
      if (known && !db.prepare('SELECT 1 FROM files WHERE hash = ?').get(known.hash)) {
        insert.run(known.hash, null, known.size, Date.now(), 0, body);
      }
    }
    db.exec('DROP TABLE note_checks; DROP TABLE note_paths; DROP TABLE note_hashes; DROP TABLE notes');
  })();
}

function addColumns(db) {
  const columns = db.prepare('PRAGMA table_info(files)').all().map((c) => c.name);
  for (const name of ['lost_path', 'note']) {
    if (!columns.includes(name)) db.exec(`ALTER TABLE files ADD COLUMN ${name} TEXT`);
  }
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
  addColumns(db);
  migrateNotes(db, dbPath);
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

// Whether a tracked file of this size is lost, or was tracked before `ctimeMs`.
// Called once per file the watcher sees.
const sizeStmts = new WeakMap();
function hasCandidate(db, size, ctimeMs) {
  let stmt = sizeStmts.get(db);
  if (!stmt) {
    stmt = db.prepare('SELECT 1 FROM files WHERE size = ? AND (path IS NULL OR created_at < ?) LIMIT 1');
    sizeStmts.set(db, stmt);
  }
  return !!stmt.get(size, ctimeMs);
}

// Paths of the present tracked files of this size.
function getPathsOfSize(db, size) {
  return db.prepare('SELECT path FROM files WHERE size = ? AND path IS NOT NULL').pluck().all(size);
}

function getCheckedHash(db, filePath, size, ctimeMs) {
  const seen = db.prepare('SELECT hash FROM hash_checks WHERE path = ? AND size = ? AND ctime_ms = ?').get(filePath, size, ctimeMs);
  return seen ? seen.hash : null;
}

function setCheckedHash(db, filePath, hash, size, ctimeMs) {
  db.prepare('INSERT OR REPLACE INTO hash_checks (path, hash, size, ctime_ms) VALUES (?, ?, ?, ?)').run(filePath, hash, size, ctimeMs);
}

function forgetCheckedHash(db, filePath) {
  db.prepare('DELETE FROM hash_checks WHERE path = ?').run(filePath);
}

// Present tracked rows whose path starts with prefix (a root dir + '/').
// The length is SQLite's own: JS counts an emoji as two characters.
function getTrackedUnder(db, prefix) {
  return db
    .prepare("SELECT id, path FROM files WHERE path IS NOT NULL AND substr(path, 1, length(@prefix)) = @prefix")
    .all({ prefix });
}

// The row lost from exactly this path since `since`, if any.
function getLostAt(db, filePath, since) {
  return db.prepare('SELECT * FROM files WHERE path IS NULL AND lost_path = ? AND lost_at > ? ORDER BY lost_at DESC').get(filePath, since);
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
// (and its tags, note and group membership) is kept so a later move can
// re-attach it.
function markLost(db, filePath) {
  db.prepare('UPDATE files SET lost_path = path, path = NULL, lost_at = ? WHERE path = ?').run(
    Date.now(),
    filePath
  );
}

// Points the row at newPath and clears its lost state.
function reattachPath(db, id, newPath, mtimeMs) {
  db.prepare(
    'UPDATE files SET path = ?, mtime_ms = ?, lost_at = NULL, lost_path = NULL WHERE id = ?'
  ).run(newPath, mtimeMs, id);
}

// Gives the copy at `to` the tags and note of the file at `from`, in a row of
// its own so that editing one leaves the other alone, and so that it joins no
// group. The row is made even if both are empty, so that the copy isn't taken
// for a new one later. Returns it, or null if the original is untracked.
function copyFile(db, from, to, { size, mtimeMs }) {
  return db.transaction(() => {
    // Whatever was recorded at `to` is about a file that is no longer there.
    db.prepare('DELETE FROM files WHERE path = ?').run(to);
    const source = getByPath(db, from);
    if (!source) return null;
    const tags = getTagsForFile(db, source.id);
    const row = insertFile(db, { hash: source.hash, filePath: to, size, mtimeMs });
    for (const name of tags) addTag(db, row.id, name);
    setNote(db, row.id, source.note);
    return getById(db, row.id);
  })();
}

// The rows of a file, or of everything inside a folder, as [{ id, path }].
// Read before the app changes the disk, so the watcher can't get there first.
function getRowsAt(db, target) {
  const exact = getByPath(db, target);
  return [...(exact ? [{ id: exact.id, path: target }] : []), ...getTrackedUnder(db, target + '/')];
}

// Follows the app renaming or moving `from` to `to`.
function relocate(db, rows, from, to) {
  db.transaction(() => {
    // Whatever else was recorded at `to` is about files no longer there.
    const moving = new Set(rows.map((row) => row.id));
    for (const { id } of getRowsAt(db, to)) if (!moving.has(id)) deleteFile(db, id);
    for (const { id, path: oldPath } of rows) {
      const newPath = to + oldPath.slice(from.length);
      db.prepare('UPDATE files SET path = ?, lost_at = NULL, lost_path = NULL WHERE id = ?').run(newPath, id);
    }
  })();
}

// Forgets files the app itself deleted, leaving nothing for a later file to
// pick up.
function purge(db, rows) {
  db.transaction(() => {
    for (const { id } of rows) deleteFile(db, id);
    db.prepare('DELETE FROM groups WHERE id NOT IN (SELECT group_id FROM group_members)').run();
  })();
}

// Stores a file's note; an empty one removes it.
function setNote(db, fileId, note) {
  db.prepare('UPDATE files SET note = ? WHERE id = ?').run(note || null, fileId);
}

// Every currently-present noted file, as { path: note }.
function getAllNotes(db) {
  const rows = db.prepare('SELECT path, note FROM files WHERE path IS NOT NULL AND note IS NOT NULL').all();
  return Object.fromEntries(rows.map((r) => [r.path, r.note]));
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
// the path it left; a file that is back in that folder (renamed) stays. A group
// whose members all left for the same place (moved together, their folder
// renamed or moved, or all deleted) stays whole. Only group rows are deleted.
// Returns whether anything changed.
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
      let stayed = 0;
      for (const m of membersOf.all(id)) {
        const from = departures.get(m.id);
        const to = m.path && path.dirname(m.path);
        // Ignoring case, so that a case-only folder rename isn't a departure.
        if (from && (!to || to.toLowerCase() !== path.dirname(from).toLowerCase())) {
          departed.push(m.id);
          destinations.add(to);
        } else if (m.path) {
          stayed += 1;
        }
      }
      if (!departed.length || (!stayed && destinations.size === 1)) continue;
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
  copyFile,
  getRowsAt,
  relocate,
  purge,
  setNote,
  getAllNotes,
  hasCandidate,
  getPathsOfSize,
  getCheckedHash,
  setCheckedHash,
  forgetCheckedHash,
  getLost,
  getLostAt,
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
