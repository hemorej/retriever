// Bounded concurrency for file work: unbounded, a big selection or scan means
// thousands of simultaneous reads (EMFILE) that starve everything else.

// Returns limit(fn): runs the async fn once fewer than `max` others are running.
function createLimiter(max) {
  let active = 0;
  const queue = [];
  const next = () => {
    if (active >= max || !queue.length) return;
    active += 1;
    const { fn, resolve, reject } = queue.shift();
    Promise.resolve().then(fn).then(resolve, reject).finally(() => { active -= 1; next(); });
  };
  return (fn) => new Promise((resolve, reject) => { queue.push({ fn, resolve, reject }); next(); });
}

// Promise.all(items.map(fn)) with at most `max` running; results keep the order.
function mapLimit(items, max, fn) {
  const limit = createLimiter(max);
  return Promise.all(items.map((item) => limit(() => fn(item))));
}

module.exports = { createLimiter, mapLimit };
