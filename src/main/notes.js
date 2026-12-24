// Per-image notes. A note belongs to image *content*, so every identical copy
// shares it, and it remembers several content hashes so that it survives edits:
//
//   note_hashes  every content version the note applies to
//   note_paths   where noted content was last seen; when the file at such a path
//                changes, the new content is added to the same note
//   note_checks  hashes of same-size files that turned out not to match
//
// Only files whose size or path already relates to a note are ever hashed.
const fs = require('fs');
const { hashFile, statAsync, missingPaths } = require('./hash');

const statements = new WeakMap();
function sql(db, text) {
  let cache = statements.get(db);
  if (!cache) statements.set(db, (cache = new Map()));
  let stmt = cache.get(text);
  if (!stmt) cache.set(text, (stmt = db.prepare(text)));
  return stmt;
}

const noteById = (db, id) => sql(db, 'SELECT id AS noteId, body AS note FROM notes WHERE id = ?').get(id);
const byHash = (db, hash) => sql(db, 'SELECT note_id FROM note_hashes WHERE hash = ?').get(hash);
const byPath = (db, filePath) => sql(db, 'SELECT * FROM note_paths WHERE path = ?').get(filePath);

function link(db, noteId, filePath, hash, size, mtimeMs) {
  sql(db, 'INSERT OR REPLACE INTO note_hashes (hash, note_id, size) VALUES (?, ?, ?)').run(hash, noteId, size);
  sql(db, 'INSERT OR REPLACE INTO note_paths (path, note_id, size, mtime_ms) VALUES (?, ?, ?, ?)')
    .run(filePath, noteId, size, mtimeMs);
  sql(db, 'DELETE FROM note_checks WHERE path = ?').run(filePath);
}

// The file's content hash, read from disk only if this version is new to us.
async function contentHash(db, filePath, size, mtimeMs, limit) {
  const seen = sql(db, 'SELECT hash FROM note_checks WHERE path = ? AND size = ? AND mtime_ms = ?').get(filePath, size, mtimeMs);
  if (seen) return seen.hash;
  const hash = await limit(() => hashFile(filePath));
  sql(db, 'INSERT OR REPLACE INTO note_checks (path, hash, size, mtime_ms) VALUES (?, ?, ?, ?)').run(filePath, hash, size, mtimeMs);
  return hash;
}

// What is known about a file's note without reading the file: { found, settled }.
// Unless settled, `found` is only the note last seen at that path (or null) and
// resolveNote has to confirm it.
function peekNote(db, filePath, size, mtimeMs) {
  const known = byPath(db, filePath);
  if (known) {
    return { found: noteById(db, known.note_id), settled: known.size === size && known.mtime_ms === mtimeMs };
  }
  // An empty file is usually one caught mid-write; its hash must not be linked.
  return { found: null, settled: !size || !sql(db, 'SELECT 1 FROM note_hashes WHERE size = ? LIMIT 1').get(size) };
}

// The note ({ noteId, note }) that applies to the file on disk, or null.
// Records what it learns: a new location of noted content, or new content at a
// noted location. `limit` bounds concurrent hashing.
async function resolveNote(db, filePath, size, mtimeMs, limit = (fn) => fn()) {
  const { found, settled } = peekNote(db, filePath, size, mtimeMs);
  if (settled) return found;
  if (!size) return null;

  const hash = await contentHash(db, filePath, size, mtimeMs, limit);
  // Re-read after the await: the note may have been cleared while hashing.
  const match = byHash(db, hash) || byPath(db, filePath);
  if (!match) return null;
  link(db, match.note_id, filePath, hash, size, mtimeMs);
  return noteById(db, match.note_id);
}

// Creates, updates or (with a blank body) deletes the note of the image at
// filePath. Resolves with { noteId, note }, both null once deleted, plus
// `created` or `merged` when that happened.
//
// `knownId` is the note the user was looking at. If the image turns out to have
// another one they weren't shown, it is never overwritten or deleted: the new
// text is added below it.
async function setNote(db, filePath, body, knownId = null) {
  const text = body.trim();
  let stat = null;
  let current;
  try {
    stat = await statAsync(filePath);
    current = await resolveNote(db, filePath, stat.size, stat.mtimeMs);
  } catch (err) {
    // The file is out of reach, but an existing note can still be edited.
    current = knownId && noteById(db, knownId);
    if (!current) throw err;
  }
  let hash;
  if (!current && text) {
    hash = await contentHash(db, filePath, stat.size, stat.mtimeMs, (fn) => fn());
    const match = byHash(db, hash); // noted through a copy while hashing
    if (match) {
      link(db, match.note_id, filePath, hash, stat.size, stat.mtimeMs);
      current = noteById(db, match.note_id);
    }
  }

  if (current) {
    const unseen = current.noteId !== knownId;
    if (!text) {
      if (unseen) return { ...current };
      sql(db, 'DELETE FROM notes WHERE id = ?').run(current.noteId);
      sql(db, 'DELETE FROM note_checks WHERE size NOT IN (SELECT size FROM note_hashes)').run();
      return { noteId: null, note: null };
    }
    const merged = unseen && !text.includes(current.note);
    const note = merged ? `${current.note}\n\n${text}` : text;
    sql(db, 'UPDATE notes SET body = ?, updated_at = ? WHERE id = ?').run(note, Date.now(), current.noteId);
    return { noteId: current.noteId, note, merged };
  }
  if (!text) return { noteId: null, note: null };
  const noteId = Number(sql(db, 'INSERT INTO notes (body, updated_at) VALUES (?, ?)').run(text, Date.now()).lastInsertRowid);
  link(db, noteId, filePath, hash, stat.size, stat.mtimeMs);
  return { noteId, note: text, created: true };
}

// Every known location of a note, as { path: { noteId, note } }.
function getAllNotes(db) {
  const rows = sql(db, `SELECT note_paths.path AS path, notes.id AS noteId, notes.body AS note
                        FROM note_paths JOIN notes ON notes.id = note_paths.note_id`).all();
  return Object.fromEntries(rows.map(({ path, noteId, note }) => [path, { noteId, note }]));
}

const PATH_TABLES = ['note_paths', 'note_checks'];

// Drops the location record for a path, or for everything inside a folder, so
// that an unrelated file landing there later doesn't inherit the note. Prefix
// lengths are SQLite's own: JS counts an emoji as two characters.
function forgetPath(db, target) {
  for (const table of PATH_TABLES) {
    sql(db, `DELETE FROM ${table} WHERE path = @target OR substr(path, 1, length(@prefix)) = @prefix`)
      .run({ target, prefix: target + '/' });
  }
}

// Carries the location records along when the app renames or moves a file.
function movePath(db, from, to) {
  forgetPath(db, to);
  for (const table of PATH_TABLES) sql(db, `UPDATE ${table} SET path = ? WHERE path = ?`).run(to, from);
}

// Forgets a file that is gone. If the watched root is gone too, its drive was
// merely disconnected and the records are kept.
function forgetIfDeleted(db, rootDir, filePath) {
  if (!fs.existsSync(filePath) && fs.existsSync(rootDir)) forgetPath(db, filePath);
}

// Forgets records under rootDir whose file disappeared while unwatched, with
// the same exception for a disconnected drive.
async function pruneMissing(db, rootDir) {
  const prefix = rootDir.endsWith('/') ? rootDir : rootDir + '/';
  const paths = new Set();
  for (const table of PATH_TABLES) {
    const rows = sql(db, `SELECT path FROM ${table} WHERE substr(path, 1, length(@prefix)) = @prefix`).all({ prefix });
    for (const { path } of rows) paths.add(path);
  }
  const missing = await missingPaths([...paths]);
  if (!missing.length || !fs.existsSync(rootDir)) return;
  // Only paths that are still missing: one may have come back meanwhile.
  for (const path of missing) if (!fs.existsSync(path)) forgetPath(db, path);
}

module.exports = { peekNote, resolveNote, setNote, getAllNotes, forgetPath, forgetIfDeleted, movePath, pruneMissing };
