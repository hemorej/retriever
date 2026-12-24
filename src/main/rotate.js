// Main-process side of on-disk rotation: hands a batch to a one-shot
// rotate-worker.js (rotations are rare, so no pool) and resolves with its
// per-file results. See rotate-worker.js for why this isn't done inline.
// Batches run one at a time, so two of them never rewrite the same file at once.
const { Worker } = require('worker_threads');
const path = require('path');

let queue = Promise.resolve();

function rotateFiles(items) {
  const result = queue.then(() => runBatch(items));
  queue = result.catch(() => {});
  return result;
}

function runBatch(items) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(path.join(__dirname, 'rotate-worker.js'));
    worker.once('message', ({ results }) => { resolve(results); worker.terminate(); });
    worker.once('error', reject);
    worker.once('exit', () => reject(new Error('Rotation stopped unexpectedly'))); // no-op once resolved
    worker.postMessage({ items });
  });
}

module.exports = { rotateFiles };
