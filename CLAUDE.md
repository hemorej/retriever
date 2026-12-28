# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Commands

```bash
pnpm install   # also runs postinstall: electron-rebuild -f -w better-sqlite3
pnpm start     # launches the app (electron .)
pnpm dist      # build:native + electron-builder: unpacked app into dist/ (rarely needed)
pnpm build:native  # optional Rust addon (needs Rust 1.100+)
cargo test --locked --manifest-path native/Cargo.toml  # Rust unit tests
```

Package management is pnpm, not npm — `pnpm-lock.yaml` is the lockfile,
`pnpm-workspace.yaml` holds the `allowBuilds` allowlist (which packages may
run postinstall/build scripts; add a new native dependency here or its
install silently no-ops) and a `minimumReleaseAge` supply-chain safety net
(new package versions aren't installable until they've been out a few days).

The JS needs no build step for development (no bundler, lint script, or JS test
suite; `pnpm dist` compiles Rust and packages). The Rust addon is the exception, see below.
The renderer is loaded as plain files (`src/renderer/index.html` script-tags
`vue.global.prod.js` from `node_modules` directly and `app.js` next to it) —
editing `src/renderer/*` takes effect on next `pnpm start`, no compile step.

To sanity-check a change without opening a window, `node --check <file>`
catches syntax errors in any of the `src/**/*.js` files.

There's no headless test harness. To actually exercise the UI, drive the
app with Playwright's `_electron` support. `npm install --no-save
playwright-core` doesn't work cleanly against pnpm's node_modules layout
(ERESOLVE crash) — instead `npm init -y && npm install playwright-core` in a
scratch directory outside the repo, then a script there can still launch
`<repo>/node_modules/electron/dist/Electron.app/.../Electron` against the
repo root and screenshot via `page.screenshot()`; see git history of this
session for a working pattern. It's a manual verification tool, not a
project dependency — never add it to this repo's package.json.

## Architecture

Three processes, connected by a narrow contextBridge surface — this shape
matters more here than in a typical Electron app because the renderer is
**sandboxed** (Electron default): it cannot `require()` anything, not
even Node built-ins like `os` or `path`. Anything the renderer needs that
isn't pure JS has to go through `src/preload/index.js` → IPC → main.

- **`src/main/index.js`** — window lifecycle, all `ipcMain.handle` endpoints.
  Owns a single `watcher` instance for a single `watchedRoot` at a time —
  choosing a new folder tears down and replaces the watcher, it does not
  layer multiple roots. `startWatching()` is the one place that changes.
  Its events carry the renderer's `watchId`, which drops those of older watches.
- **`src/main/watcher.js`** — chokidar wrapped with the identity model
  (see below) and normalized into `{type, ...}` events forwarded to the
  renderer as a single `fs-event` IPC channel. Event types: `added`, `changed`,
  `removed`, `lost`, `moved`, `note`, `ready`, `error`.
- **`src/main/db.js`** — better-sqlite3, schema inline in the file. Tables:
  `files` (hash-keyed), `tags`, `file_tags`, `groups`, `group_members`.
- **`src/main/notes.js`** — per-image notes, keyed by content so copies share
  them. Deliberately separate from `files`: a note keeps several hashes
  (`note_hashes`) and remembers where noted content was seen (`note_paths`), so
  an edit saved over the same path keeps its note. Untagged files that share a
  noted image's size are hashed in the background and the misses remembered in
  `note_checks`; the note then arrives as a separate `note` event.
- **`src/main/hash.js`** — xxhash64 over full file contents; used only for
  identity, not security.
- **`src/main/dimensions.js`** — image size from the file header; **`limit.js`** —
  bounded concurrency for anything that touches many files.
- **`src/main/thumbnails.js`** + **`thumbnail-worker.js`** — disk-cached grid
  thumbnails (key = path+size+mtime+dimension+quality) and TIFF PNG previews,
  generated inside a worker_thread pool by the Rust addon, falling back to
  `sips` (spawning from main fails with EBADF and would block IPC).
- **`src/main/metadata.js`** — JPEG/PNG metadata stripping: calls the Rust
  addon, with a pure-JS fallback.
- **`src/main/rotate.js`** + **`rotate-worker.js`**, **`exif-orientation.js`** —
  lossless rotation written to disk (`jpegtran`, `sips`, or the EXIF tag).
- Contact-sheet PDF export (pdfkit) also lives in `main/index.js`.
- **`src/preload/index.js`** — the entire `window.retriever` API surface.
  If the renderer needs a new capability, it's added here as a thin
  `ipcRenderer.invoke` wrapper, plus the matching `ipcMain.handle` in
  `main/index.js`. Never add a Node `require()` here beyond `electron`.
- **`src/renderer/app.js`** — the whole UI. One file, Vue 3 (global/runtime
  compiler build — templates are plain strings compiled at runtime, which
  is why `index.html`'s CSP allows `'unsafe-eval'` for `script-src`; that's
  safe here because everything loaded is local `file:`, nothing remote).
  Root `App` component's `setup()` holds all app state as one `reactive()`
  object; a handful of small presentational components (`ContextMenu`,
  `TagMenu`, `FilterPanel`, dialogs, `ShortcutsSheet`, `TreeNode`) are
  defined above it and registered via `app.component`.

### Rust addon (`native/`)

`lib.rs` holds only the Node-API bindings; logic and tests are in `metadata.rs`
and `thumbnail.rs`. `src/main/native.js` loads the built
`src/main/retriever_native.node` or returns null, so a missing or stale build is
silent: rerun `pnpm build:native` after Rust changes (`pnpm dist` does it itself).
Keep the JS fallbacks behaving like the Rust code. Commit `Cargo.lock`;
`.cargo/config.toml` sets a 3-day minimum publish age for crates.

### The identity model (read this before touching watcher.js or db.js)

Files are identified by content hash, not path, so a moved/renamed file
keeps its tags and group membership. The critical asymmetry: **untagged
files are never hashed or written to the db** — only files the user
tags or groups get a row (`ensureTracked` in watcher.js is the only place
that happens). This keeps the catalog small regardless of library size and
means most `add`/`unlink` events are just reported to the UI as plain
filesystem entries with no db lookup at all. When a *tracked* file
disappears, its row is kept with `path = NULL` ("lost") rather than
deleted (unless its `/Volumes` drive is merely unmounted); a new file whose size matches a lost row gets hash-compared, and
a match re-points the row (`moved`) instead of creating a new one. Identical
copies have a row each. Tags and notes follow a copy or move; groups are
confined to their folder, so a copy joins none and a moved file leaves its
group (`copyTags`/`moveToFolder` in db.js, `settleGroups` for outside moves).

### Renderer performance guardrails — don't remove these without reason

`app.js` batches incoming `fs-event` messages (`queueFsEvent`/`flushFsEvents`,
50ms, 300ms while the initial scan is indexing) instead of applying each one
as its own Vue reactive mutation. Watching a folder with tens of thousands of
files (a broad root like `~/Pictures`) previously hung the renderer entirely
before this existed.

Related guardrails in the same file, all serving the same problem:

- The grid is **virtualized** (`gridLayout`, `renderedEntries`,
  `GRID_OVERSCAN_ROWS`): only rows overlapping the scroll viewport mount, and
  explicit CSS-grid row placement keeps the scrollbar true to the full height.
  Expanded groups span multiple cells/rows and add `GROUP_BOX_EXTRA` to their
  starting row, which the layout math accounts for.
- The viewer filmstrip is not virtualized; `filmstripOrder` windows it to
  `FILMSTRIP_WINDOW` entries around the active file.
- `state.filters.includeSubfolders` defaults `false` and `beginWatch()`
  sets `folderFilter` to the watched root itself — browsing is scoped to
  one folder's direct contents by default, not the whole recursive tree.
- The "just added" ring reads `state.newPaths`, filled per event batch and
  only outside scans. Don't drive it from a ticking clock: the root template
  holds every tile, so a tick re-renders the whole app.
- Thumbnail requests queue in the renderer (`requestGridThumb`), the latest
  render's first, so tiles on screen never wait for ones scrolled past.
- The contact sheet's source strip is windowed too (`sheetStrip`).
- `state.imagePreviews` (multi-MB TIFF data URLs) is capped at `MAX_PREVIEWS`.
- `sortedFolderFiles` sorts before filtering, on keys read once per file.
- Tiles use `get-thumbnail` (small, cached) via `gridThumbSrc`, never
  full-resolution files or `get-image-preview` (2000px PNG, TIFF only).
- `selectionSet` gives O(1) selection lookups per tile.

`style.css`'s `.tile-grid` uses `minmax(0, 1fr)` columns, not bare `1fr` —
plain `1fr` grid blowout when tile images are large (columns size to
content instead of the track) is a real bug that was hit and fixed here.

### Design source of truth

The original design handoff (`design_handoff_retriever/`: HTML mockup plus a
README of tokens and interaction specs) was removed from version control, so
it is not in the repo. `src/renderer/style.css` and `app.js` are a from-scratch
reimplementation of it; treat `style.css`'s CSS variables as the token source
of truth now.

Scope note: nearly all context-menu/toolbar actions are wired to real
operations (rename, duplicate, move/copy with conflict handling and
drag-and-drop, trash, reveal in Finder, tag/untag, group, JPEG/PNG metadata
stripping, external editor, contact-sheet export). Rotation previews as a CSS
transform and is written to disk on ⌘S. Remaining stubs: ⌘, preferences and parent-folder navigation — grep
`app.js` for `toast(` calls saying "isn't available" / "aren't implemented".
Undo (⌘Z) covers only tag changes and rotations.
