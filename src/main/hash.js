const fs = require('fs');
const { createXXHash64 } = require('hash-wasm');
const { mapLimit } = require('./limit');

// Identity hashing, not security — xxhash64 (hex string) streamed over the
// whole file.
// Fine for photo-sized files; if the library ever includes huge originals,
// swap in a cheap first/last-N-KB signature as a pre-filter before this.
async function hashFile(filePath) {
  const hasher = await createXXHash64();
  hasher.init();

  await new Promise((resolve, reject) => {
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hasher.update(chunk));
    stream.on('end', resolve);
    stream.on('error', reject);
  });

  return hasher.digest('hex');
}

// { size, mtimeMs } with mtime rounded to whole ms, the form stored in
// files.mtime_ms. Currently unused by the app (watcher.js uses statAsync).
function statSync(filePath) {
  const st = fs.statSync(filePath);
  return { size: st.size, mtimeMs: Math.round(st.mtimeMs) };
}

// Async counterpart of statSync; rejects if the file is gone.
async function statAsync(filePath) {
  const st = await fs.promises.stat(filePath);
  return { size: st.size, mtimeMs: Math.round(st.mtimeMs) };
}

// The paths that no longer exist, in order. One that merely can't be reached
// (permissions, a stalled network share) doesn't count as missing.
async function missingPaths(paths) {
  const gone = await mapLimit(paths, 16, (p) => fs.promises.stat(p).then(
    () => false,
    (err) => err.code === 'ENOENT' || err.code === 'ENOTDIR',
  ));
  return paths.filter((_, i) => gone[i]);
}

module.exports = { hashFile, statSync, statAsync, missingPaths };
