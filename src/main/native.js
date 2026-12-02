// Optional Rust addon (native/, built with `pnpm build:native`). Evaluates to
// null when it isn't built, and callers keep their existing JS / sips path.
let native = null;
try {
  native = require('./retriever_native.node');
} catch (err) {
  if (err.code !== 'MODULE_NOT_FOUND') console.error('[native] failed to load', err);
}

module.exports = native;
