(function () {
  const { createApp, reactive, ref, computed, onMounted, onUnmounted, nextTick, watch } = Vue;

  // ---------- helpers ----------
  // Fixed column count for the main grid — the thumbnail-size slider changes
  // row height, not column count, matching the design's fixed 6-up layout.
  const GRID_COLS = 6;
  const EDITOR_CONFIRM_ABOVE = 15;
  const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.tif', '.tiff']);
  function isImagePath(p) {
    const i = p.lastIndexOf('.');
    return i !== -1 && IMAGE_EXTENSIONS.has(p.slice(i).toLowerCase());
  }
  function basename(p) { const parts = p.split('/'); return parts[parts.length - 1]; }
  function dirname(p) { const parts = p.split('/'); parts.pop(); return parts.join('/'); }
  function extname(p) { const b = basename(p); const i = b.lastIndexOf('.'); return i <= 0 ? '' : b.slice(i + 1).toLowerCase(); }
  function stripExt(p) { const b = basename(p); const i = b.lastIndexOf('.'); return i <= 0 ? b : b.slice(0, i); }
  function uid(prefix) { return prefix + Math.random().toString(36).slice(2, 9); }
  function fileUrl(p) { return 'file://' + p.split('/').map(encodeURIComponent).join('/'); }
  // Spellings of one format share a filter chip.
  function fileType(p) { const e = extname(p); return e === 'jpeg' ? 'jpg' : e === 'tiff' ? 'tif' : e; }
  function isTiffPath(p) { return /\.tiff?$/i.test(p); }
  function fmtBytes(n) {
    if (n == null) return '—';
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(0) + ' KB';
    return (n / (1024 * 1024)).toFixed(1) + ' MB';
  }
  function fmtDate(ms) {
    if (!ms) return '—';
    const d = new Date(ms);
    return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) + ', ' +
      d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
  }
  // Runs the async fn over items, at most `max` at a time.
  async function eachLimit(items, max, fn) {
    const queue = [...items];
    await Promise.all(Array.from({ length: Math.min(max, queue.length) }, async () => {
      while (queue.length) await fn(queue.shift());
    }));
  }
  function preloadImage(src) {
    return new Promise((resolve) => { const img = new Image(); img.onload = img.onerror = resolve; img.src = src; });
  }
  function isTypingTarget(el) {
    return el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable);
  }

  // In colour-scale order, red to dark green. A file holds at most one verdict
  // (select, reject, maybe) and one of the others; main/db.js enforces it.
  const TAGS = [
    { name: 'reject', className: 't-reject', var: 'var(--tag-reject)' },
    { name: 'maybe', className: 't-maybe', var: 'var(--tag-maybe)' },
    { name: 'longlist', className: 't-longlist', var: 'var(--tag-longlist)' },
    { name: 'shortlist', className: 't-shortlist', var: 'var(--tag-shortlist)' },
    { name: 'published', className: 't-published', var: 'var(--tag-published)' },
    { name: 'finalist', className: 't-finalist', var: 'var(--tag-finalist)' },
    { name: 'select', className: 't-select', var: 'var(--tag-select)' },
  ];
  const TAG_BY_KEY = { 1: 'select', 2: 'reject', 3: 'maybe', 4: 'published', 5: 'longlist', 6: 'shortlist', 7: 'finalist' };
  // Sort a folder falls back to when the user has never explicitly sorted it.
  const DEFAULT_SORT = { mode: 'name', dir: 'asc' };
  // Contact-sheet layout/export settings are per-tab (README: "remembered
  // per tab"), so each tab gets its own copy rather than one shared object.
  function defaultSheet() {
    return {
      selected: [], pageSize: 'letter', orientation: 'portrait', customW: 8.5, customH: 11,
      bg: '#1b1b1c', thumbSize: 110, captionOn: true, captionSize: 6, captionFace: 'fira', captionColor: '#b5b2af',
      page: 1, filenameStem: null, onlyTaggedSelect: false, includeSubfolders: false,
    };
  }
  function tagMeta(name) { return TAGS.find((t) => t.name === name) || { className: '', var: '#888' }; }
  // A file's tags in TAGS order, so swatches and pills don't depend on which was added first.
  function orderedTags(tags) { return TAGS.filter((t) => tags.includes(t.name)).map((t) => t.name); }

  // ---------- small shared components ----------
  const AppMark = {
    props: { size: { type: Number, default: 18 }, fill: { type: String, default: '#c9a24d' } },
    template: `<span :style="{
      display: 'inline-block', width: size + 'px', height: size + 'px', flex: 'none',
      backgroundColor: fill,
      WebkitMaskImage: 'url(./icon.png)', maskImage: 'url(./icon.png)',
      WebkitMaskSize: 'contain', maskSize: 'contain',
      WebkitMaskRepeat: 'no-repeat', maskRepeat: 'no-repeat',
      WebkitMaskPosition: 'center', maskPosition: 'center',
    }"></span>`,
  };

  const Toast = {
    props: { message: String, kind: { type: String, default: 'success' } },
    template: `<transition name="toast">
      <div v-if="message" :style="kind === 'error' ? 'background:rgba(201,80,63,.88);border:1px solid rgba(201,80,63,1);color:#fff;' : kind === 'notice' ? 'background:rgba(230,180,34,.88);border:1px solid rgba(230,180,34,1);color:#1f1f21;' : 'background:rgba(74,157,95,.88);border:1px solid rgba(74,157,95,1);color:#fff;'" style="position:fixed;left:50%;bottom:38px;transform:translateX(-50%);font-weight:500;font-size:12px;padding:9px 14px;border-radius:7px;box-shadow:0 12px 30px -10px rgba(0,0,0,.7);z-index:100;font-family:Geist,system-ui,sans-serif">{{ message }}</div>
    </transition>`,
  };

  const TreeNode = {
    name: 'TreeNode',
    props: {
      node: Object, depth: { type: Number, default: 0 }, activePath: String,
      // subfolders: reactive Map(dirPath -> [{name, path}]), populated
      // independently of the image-only fs watcher (see list-subfolders in
      // main/index.js) — real filesystem structure, not just image-bearing
      // folders, so empty/RAW/non-image subdirs still show up and expand.
      subfolders: Object, expanded: Object, loadSubfolders: Function,
      autoExpandDepth: { type: Number, default: 2 }, persistExpansion: Function,
    },
    emits: ['select', 'contextmenu', 'drop-files'],
    data() { return { dragOver: false }; },
    computed: {
      open() { return this.expanded.has(this.node.path); },
      childList() {
        const byName = new Map();
        for (const c of this.node.children.values()) byName.set(c.name, c);
        const sub = this.subfolders.get(this.node.path);
        if (sub) {
          for (const s of sub) {
            if (!byName.has(s.name)) byName.set(s.name, { name: s.name, path: s.path, children: new Map(), count: 0 });
          }
        }
        return Array.from(byName.values()).sort((a, b) => a.name.localeCompare(b.name));
      },
    },
    created() {
      this.loadSubfolders(this.node.path);
      if (this.depth < this.autoExpandDepth) this.expanded.add(this.node.path);
    },
    methods: {
      toggle() {
        this.expanded.has(this.node.path) ? this.expanded.delete(this.node.path) : this.expanded.add(this.node.path);
        if (this.persistExpansion) this.persistExpansion();
      },
      // Only react to drags that carry tiles from the grid (see onTileDragStart),
      // not arbitrary text/files dragged in from elsewhere.
      isTileDrag(e) { return e.dataTransfer && Array.from(e.dataTransfer.types).includes('application/x-retriever-files'); },
      onDragOver(e) {
        if (!this.isTileDrag(e)) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = 'move';
        this.dragOver = true;
      },
      onDragLeave(e) {
        if (e.currentTarget.contains(e.relatedTarget)) return; // moved onto a child span, still inside the row
        this.dragOver = false;
      },
      onDrop(e) {
        this.dragOver = false;
        if (!this.isTileDrag(e)) return;
        e.preventDefault();
        let paths;
        try { paths = JSON.parse(e.dataTransfer.getData('application/x-retriever-files')); } catch (_) { return; }
        if (Array.isArray(paths) && paths.length) this.$emit('drop-files', paths, this.node.path);
      },
    },
    template: `
      <div>
        <div class="tree-row" :class="{ current: node.path === activePath, 'drop-target': dragOver }" :style="{ paddingLeft: (8 + depth * 14) + 'px' }"
             @click="$emit('select', node.path)" @contextmenu.prevent="$emit('contextmenu', $event, node.path)"
             @dragover="onDragOver" @dragleave="onDragLeave" @drop="onDrop">
          <span class="disclosure" v-if="childList.length" @click.stop="toggle">{{ open ? '▾' : '▸' }}</span>
          <span class="disclosure" v-else></span>
          <span class="subdir-dot" v-if="childList.length">·</span>
          <span class="name">{{ node.name }}</span>
          <span class="count">{{ node.count }}</span>
        </div>
        <template v-if="open">
          <tree-node v-for="c in childList" :key="c.path" :node="c" :depth="depth + 1" :active-path="activePath"
                     :subfolders="subfolders" :expanded="expanded" :load-subfolders="loadSubfolders" :auto-expand-depth="autoExpandDepth"
                     :persist-expansion="persistExpansion" @select="$emit('select', $event)"
                     @contextmenu="(e, p) => $emit('contextmenu', e, p)"
                     @drop-files="(paths, dest) => $emit('drop-files', paths, dest)"></tree-node>
        </template>
      </div>`,
  };

  // In-place editor for an image's note. Saves on blur or ⌘↩; esc reverts.
  // Keyed by path at the call site, so one instance only ever edits one file.
  // `save` and `close` are functions rather than events because they are still
  // needed after unmounting, when Vue drops emitted events.
  const NoteField = {
    props: {
      path: String, text: String, autofocus: Boolean,
      unsaved: String, // text left over from a save that failed
      save: Function, // (path, body) => the stored text, or null if that failed
      close: Function,
    },
    data() { return { draft: this.unsaved || this.text, saved: this.text }; },
    watch: {
      // An outside update only replaces an untouched draft.
      text(next) { if (this.draft.trim() === this.saved) this.draft = next; this.saved = next; },
      autofocus(on) { if (on) this.focus(); },
    },
    mounted() {
      if (this.autofocus) this.focus();
      window.addEventListener('beforeunload', this.saveOnExit);
    },
    beforeUnmount() {
      window.removeEventListener('beforeunload', this.saveOnExit);
      this.finish();
    },
    methods: {
      // Retried next frame so the closing context menu doesn't keep focus.
      focus() {
        const go = () => this.$refs.input && this.$refs.input.focus();
        go();
        requestAnimationFrame(go);
      },
      // Resolves with whether the draft is stored.
      commit() {
        const body = this.draft.trim();
        if (this.sending && this.sending.body === body) return this.sending.done;
        if (body === this.saved) return Promise.resolve(true);
        const done = this.save(this.path, body).then((stored) => {
          if (this.sending === sending) this.sending = null;
          if (stored === null) return false;
          if (this.draft.trim() === body) this.draft = stored;
          this.saved = stored;
          return true;
        });
        const sending = { body, done };
        this.sending = sending;
        return done;
      },
      async finish() {
        const { path, close } = this;
        const stored = await this.commit();
        if (stored && document.activeElement !== this.$refs.input) close(path);
      },
      onBlur() {
        // Still the active element: only the window lost focus, so keep editing.
        if (document.activeElement !== this.$refs.input) this.finish();
      },
      // No time to wait for anything once the page is going away.
      saveOnExit() {
        const body = this.draft.trim();
        if (body !== this.saved) window.retriever.setNote(this.path, body);
      },
      revert(e) { this.draft = this.saved; e.target.blur(); },
    },
    template: `
      <div class="note-field">
        <div class="meta-label">note</div>
        <textarea ref="input" v-model="draft" rows="2" placeholder="Type a note…" @blur="onBlur"
                  @keydown.stop @keydown.esc="revert" @keydown.meta.enter="$event.target.blur()"></textarea>
      </div>`,
  };

  const ContextMenu = {
    props: { x: Number, y: Number, isGroup: Boolean, canGroup: Boolean, canNote: Boolean, hasNote: Boolean },
    emits: ['action', 'close'],
    template: `
      <div class="context-menu" :style="{ left: x + 'px', top: y + 'px' }" @click.stop @contextmenu.prevent>
        <div class="item primary" @click="$emit('action', 'open-editor')"><span>Open in Editor</span></div>
        <div class="item" @click="$emit('action', 'rename')"><span>Rename…</span><span class="hint">↩</span></div>
        <div class="item" @click="$emit('action', 'duplicate')"><span>Duplicate</span><span class="hint">⌘D</span></div>
        <div class="sep"></div>
        <div class="item" @click="$emit('action', 'move')"><span>Move to…</span><span class="hint">›</span></div>
        <div class="item" @click="$emit('action', 'copy')"><span>Copy to…</span><span class="hint">›</span></div>
        <div class="item" @click="$emit('action', 'tag')"><span>Tag</span><span class="hint">›</span></div>
        <div class="item" :class="{ disabled: !canNote }" @click="$emit('action', 'edit-note')"><span>{{ hasNote ? 'Edit note' : 'Add note' }}</span></div>
        <div v-if="hasNote" class="item" :class="{ disabled: !canNote }" @click="$emit('action', 'clear-note')"><span>Clear notes</span></div>
        <div class="sep"></div>
        <div class="item" :class="{ disabled: !canGroup }" @click="$emit('action', 'group')"><span>Group selection</span><span class="hint">⌘G</span></div>
        <div class="item" @click="$emit('action', 'rotate')"><span>Rotate</span><span class="hint">[ ]</span></div>
        <div class="item" @click="$emit('action', 'save-rotation')"><span>Save rotation to file</span></div>
        <div class="item" @click="$emit('action', 'strip-metadata')"><span>Remove all metadata</span></div>
        <div class="sep"></div>
        <div class="item" @click="$emit('action', 'reveal')"><span>Reveal in Finder</span></div>
        <div class="sep"></div>
        <div class="item" @click="$emit('action', 'delete')"><span>Delete…</span><span class="hint">⌫</span></div>
      </div>`,
  };

  const FolderContextMenu = {
    props: { x: Number, y: Number, isRoot: Boolean },
    emits: ['action', 'close'],
    template: `
      <div class="context-menu" :style="{ left: x + 'px', top: y + 'px', width: '190px' }" @click.stop @contextmenu.prevent>
        <div class="item primary" @click="$emit('action', 'open-new-tab')"><span>Open in New Tab</span></div>
        <div class="sep"></div>
        <div class="item" :class="{ disabled: isRoot }" @click="$emit('action', 'rename')"><span>Rename…</span></div>
        <div class="item" :class="{ disabled: isRoot }" @click="$emit('action', 'delete')"><span>Delete…</span></div>
      </div>`,
  };

  const RenameDialog = {
    props: { title: String, value: String },
    emits: ['close', 'rename'],
    data() { return { name: this.value }; },
    mounted() { this.$refs.input.focus(); this.$refs.input.select(); },
    template: `
      <div class="overlay" @mousedown.self="$emit('close')">
        <div class="dialog" style="width:380px">
          <div class="dialog-head">
            <span class="title">{{ title }}</span>
            <span class="close" @click="$emit('close')">×</span>
          </div>
          <div class="dialog-body">
            <input ref="input" class="res-field" style="width:100%;box-sizing:border-box" v-model="name"
                   @keydown.enter.stop="$emit('rename', name)" @keydown.esc.stop="$emit('close')" />
          </div>
          <div class="dialog-footer">
            <div class="actions">
              <div class="btn ghost" @click="$emit('close')">Cancel</div>
              <div class="btn accent" @click="$emit('rename', name)">Rename</div>
            </div>
          </div>
        </div>
      </div>`,
  };

  // Asked once per colliding file during a move; `remaining` is how many more
  // collisions follow, so "apply to all" can say what it will cover.
  const ConflictDialog = {
    props: { name: String, destName: String, remaining: Number, mode: String },
    emits: ['choose', 'cancel'],
    data() { return { applyAll: false }; },
    template: `
      <div class="overlay">
        <div class="dialog" style="width:430px">
          <div class="dialog-head">
            <span class="title">File already exists</span>
            <span class="close" @click="$emit('cancel')">×</span>
          </div>
          <div class="dialog-body">
            <div class="md-kept-note">“{{ name }}” already exists in “{{ destName }}”. Replace sends the existing file to the Trash.</div>
            <label v-if="remaining > 0" style="display:flex;align-items:center;gap:8px;font-size:12px;cursor:pointer">
              <input type="checkbox" v-model="applyAll" /> Apply to all {{ remaining }} remaining conflict{{ remaining === 1 ? '' : 's' }}
            </label>
          </div>
          <div class="dialog-footer">
            <div class="actions">
              <div class="btn ghost" @click="$emit('cancel')">Cancel {{ mode }}</div>
              <div class="btn" @click="$emit('choose', 'skip', applyAll)">Skip</div>
              <div class="btn" @click="$emit('choose', 'keep', applyAll)">Keep both</div>
              <div class="btn danger" @click="$emit('choose', 'replace', applyAll)">Replace</div>
            </div>
          </div>
        </div>
      </div>`,
  };

  const ConfirmDialog = {
    props: { title: String, message: String, confirmLabel: { type: String, default: 'Confirm' }, confirmClass: { type: String, default: 'danger' } },
    emits: ['close', 'confirm'],
    template: `
      <div class="overlay" @mousedown.self="$emit('close')">
        <div class="dialog" style="width:380px">
          <div class="dialog-head">
            <span class="title">{{ title }}</span>
            <span class="close" @click="$emit('close')">×</span>
          </div>
          <div class="dialog-body">
            <div class="md-kept-note">{{ message }}</div>
          </div>
          <div class="dialog-footer">
            <div class="actions">
              <div class="btn ghost" @click="$emit('close')">Cancel</div>
              <div class="btn" :class="confirmClass" @click="$emit('confirm')">{{ confirmLabel }}</div>
            </div>
          </div>
        </div>
      </div>`,
  };

  const TagMenu = {
    props: { x: Number, y: Number },
    emits: ['pick', 'close'],
    data() { return { tags: TAGS }; },
    template: `
      <div class="context-menu" style="width:150px" :style="{ left: x + 'px', top: y + 'px' }" @click.stop>
        <div class="item" v-for="t in tags" :key="t.name" @click="$emit('pick', t.name)">
          <span style="display:flex;align-items:center;gap:8px"><span :style="{ width: '8px', height: '8px', borderRadius: '2px', background: t.var, display: 'inline-block' }"></span>{{ t.name }}</span>
        </div>
        <div class="sep"></div>
        <div class="item" @click="$emit('pick', null)"><span>Clear tags</span><span class="hint">0</span></div>
      </div>`,
  };

  const FilterPanel = {
    props: { filters: Object, counts: Object, tagStateRows: Array, groupStateRows: Array, totalShown: Number, totalAll: Number },
    emits: ['apply', 'reset', 'close', 'tag-state', 'group-state'],
    data() { return { tags: TAGS }; },
    methods: {
      toggleTag(name) {
        this.filters.tags.has(name) ? this.filters.tags.delete(name) : this.filters.tags.add(name);
      },
      toggleType(t) {
        this.filters.types.has(t) ? this.filters.types.delete(t) : this.filters.types.add(t);
      },
    },
    template: `
      <div class="filter-panel">
        <div class="fp-head">
          <span class="title">Filter</span>
          <span class="count">{{ totalShown }} of {{ totalAll }}</span>
          <span class="reset" @click="$emit('reset')">Reset</span>
        </div>
        <div class="fp-body">
          <div class="fp-section">
            <div class="fp-section-label">Tags</div>
            <div>
              <div v-for="t in tags" :key="t.name" class="fp-check-row" :class="{ active: filters.tags.has(t.name) }" @click="toggleTag(t.name)">
                <span class="checkbox" :class="{ checked: filters.tags.has(t.name) }">✓</span>
                <span :style="{ width: '8px', height: '8px', borderRadius: '2px', background: t.var, display: 'inline-block' }"></span>
                {{ t.name }}
                <span style="margin-left:auto;font-size:10px;color:#8f8c89;font-family:'Geist Mono',ui-monospace,monospace">{{ counts.byTag[t.name] || 0 }}</span>
              </div>
            </div>
            <div class="fp-match-row">
              <span class="pill-toggle" :class="{ on: filters.tagMatch === 'any' }" @click="filters.tagMatch = 'any'">any</span>
              <span class="pill-toggle" :class="{ on: filters.tagMatch === 'all' }" @click="filters.tagMatch = 'all'">all</span>
              <span>· match</span>
            </div>
          </div>
          <div class="fp-section">
            <div class="fp-section-label">File type</div>
            <div style="display:flex;flex-wrap:wrap;gap:6px">
              <span v-for="(n, ext) in counts.byType" :key="ext" class="type-chip" :class="{ on: filters.types.has(ext) }" @click="toggleType(ext)">{{ ext }} {{ n }}</span>
            </div>
          </div>
          <div class="fp-section">
            <div class="fp-section-label">Tagging</div>
            <div>
              <div v-for="r in tagStateRows" :key="r.name" class="fp-check-row compact" @click="$emit('tag-state', r.name)">
                <span class="checkbox" :class="{ checked: filters.tagState === r.name }">✓</span>
                <span class="tree-swatch" :class="'swatch-' + r.name"></span>{{ r.name }}
                <span style="margin-left:auto;font-size:10px;color:#8f8c89;font-family:'Geist Mono',ui-monospace,monospace">{{ r.count }}</span>
              </div>
            </div>
          </div>
          <div class="fp-section">
            <div class="fp-section-label">Groups</div>
            <div>
              <div v-for="r in groupStateRows" :key="r.name" class="fp-check-row compact" @click="$emit('group-state', r.name)">
                <span class="checkbox" :class="{ checked: filters.groupState === r.name }">✓</span>
                <span class="tree-swatch" :class="'swatch-' + r.name"></span>{{ r.name }}
                <span style="margin-left:auto;font-size:10px;color:#8f8c89;font-family:'Geist Mono',ui-monospace,monospace">{{ r.count }}</span>
              </div>
            </div>
          </div>
          <div class="fp-section">
            <div class="fp-section-label">Other</div>
            <div>
              <div class="fp-check-row compact" @click="filters.includeSubfolders = !filters.includeSubfolders">
                <span class="checkbox" :class="{ checked: filters.includeSubfolders }">✓</span>Include subfolders
              </div>
            </div>
          </div>
          <div class="fp-footer">
            <div class="btn-accent-block" @click="$emit('apply')">Apply</div>
            <div class="btn-ghost" @click="$emit('close')">Close</div>
          </div>
        </div>
      </div>`,
  };

  const MassRenameDialog = {
    props: { files: Array, folderLabel: String },
    emits: ['close', 'rename'],
    data() {
      return {
        literal: 'renamed', postfix: '', startAt: 1, digits: 3, separator: '_', caseMode: 'lower',
        useCounter: true, useCaptureDate: false, useDimensions: false, useOriginalName: false, useFolder: false,
        loadingDims: false,
      };
    },
    watch: {
      // Read only once they're part of the pattern.
      async useDimensions(on) {
        const files = this.files.filter((f) => !f.dims);
        if (!on || !files.length || this.loadingDims) return;
        this.loadingDims = true;
        try {
          const dims = await window.retriever.getDimensions(files.map((f) => f.path));
          files.forEach((f, i) => { if (dims[i]) f.dims = dims[i]; });
        } finally {
          this.loadingDims = false;
        }
      },
    },
    methods: {
      rename() {
        if (this.useDimensions && this.loadingDims) return; // names still hold placeholders
        this.$emit('rename', this.previews);
      },
      captureDateStr(f) {
        if (!f.mtimeMs) return '….-..-..';
        const d = new Date(f.mtimeMs);
        const pad = (n) => String(n).padStart(2, '0');
        return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
      },
      dimensionsStr(f) { return f.dims ? `${f.dims.w}x${f.dims.h}` : '…x…'; },
      folderName(f) { const parts = f.path.split('/'); return parts[parts.length - 2] || ''; },
      focusLiteral() { this.$refs.literalInput?.focus(); },
      focusPostfix() { this.$refs.postfixInput?.focus(); },
    },
    computed: {
      // Zero-padding width for the counter; tolerate empty/invalid input while typing.
      counterDigits() {
        const n = Math.floor(Number(this.digits));
        return Number.isFinite(n) ? Math.min(Math.max(n, 1), 10) : 3;
      },
      previews() {
        return this.files.map((f, i) => {
          const ext = extname(f.path) ? '.' + extname(f.path) : '';
          const parts = [];
          if (this.literal) parts.push(this.literal);
          if (this.useCaptureDate) parts.push(this.captureDateStr(f));
          if (this.useDimensions) parts.push(this.dimensionsStr(f));
          if (this.useOriginalName) parts.push(stripExt(f.name));
          if (this.useFolder) parts.push(this.folderName(f));
          if (this.useCounter) parts.push(String(this.startAt + i).padStart(this.counterDigits, '0'));
          let base = parts.join(this.separator) || stripExt(f.name);
          if (this.postfix) base += this.separator + this.postfix;
          if (this.caseMode === 'lower') base = base.toLowerCase();
          if (this.caseMode === 'upper') base = base.toUpperCase();
          return { old: f.name, next: base + ext, file: f };
        });
      },
    },
    template: `
      <div class="overlay" @mousedown.self="$emit('close')">
        <div class="dialog mass-rename-dialog" style="width:720px">
          <div class="dialog-head">
            <span class="title">Rename {{ files.length }} file{{ files.length === 1 ? '' : 's' }}</span>
            <span class="meta">{{ folderLabel }}</span>
            <span class="close" @click="$emit('close')">×</span>
          </div>
          <div class="dialog-body">
            <div style="display:flex;flex-direction:column;gap:7px">
              <div class="fp-section-label">Pattern</div>
              <div class="pattern-field">
                <input ref="literalInput" v-model="literal" style="background:transparent;border:none;outline:none;color:#f0cf72;font:11.5px 'Geist Mono',ui-monospace,monospace;width:120px" />
                <template v-if="useCaptureDate"><span class="dot">·</span><span class="pattern-token" title="click to remove" @click="useCaptureDate = false">{capture:yyyy-mm-dd}</span></template>
                <template v-if="useDimensions"><span class="dot">·</span><span class="pattern-token" title="click to remove" @click="useDimensions = false">{dimensions}</span></template>
                <template v-if="useOriginalName"><span class="dot">·</span><span class="pattern-token" title="click to remove" @click="useOriginalName = false">{original name}</span></template>
                <template v-if="useFolder"><span class="dot">·</span><span class="pattern-token" title="click to remove" @click="useFolder = false">{folder}</span></template>
                <template v-if="useCounter"><span class="dot">·</span><span class="pattern-token" title="click to remove" @click="useCounter = false">{counter:{{ String(startAt).padStart(counterDigits,'0') }}}</span></template>
                <span class="dot">·</span>
                <input ref="postfixInput" v-model="postfix" placeholder="+ text after" style="background:transparent;border:none;outline:none;color:#f0cf72;font:11.5px 'Geist Mono',ui-monospace,monospace;width:90px" />
                <span class="caret"></span>
              </div>
              <div class="token-palette">
                <span class="token-pill" @click="focusLiteral">+ text</span>
                <span class="token-pill" :class="{ active: useCounter }" @click="useCounter = !useCounter">+ counter</span>
                <span class="token-pill" :class="{ active: useCaptureDate }" @click="useCaptureDate = !useCaptureDate">+ capture date</span>
                <span class="token-pill" :class="{ active: useOriginalName }" @click="useOriginalName = !useOriginalName">+ original name</span>
                <span class="token-pill" :class="{ active: useFolder }" @click="useFolder = !useFolder">+ folder</span>
                <span class="token-pill" :class="{ active: useDimensions }" @click="useDimensions = !useDimensions">+ dimensions</span>
                <span class="token-pill" :class="{ active: !!postfix }" @click="focusPostfix">+ text after</span>
              </div>
            </div>
            <div class="opts-row">
              <span>Start at <input class="v" v-model.number="startAt" style="width:34px;background:transparent;border:none;outline:none" /></span>
              <span>Digits <input class="v" v-model.number="digits" style="width:24px;background:transparent;border:none;outline:none" /></span>
              <span>Separator <input class="v" v-model="separator" style="width:20px;background:transparent;border:none;outline:none" /></span>
              <span>Case
                <select v-model="caseMode" style="background:#232325;color:#e6e4e2;border:none;border-radius:4px;font:inherit">
                  <option value="lower">lower</option><option value="upper">upper</option><option value="keep">keep</option>
                </select>
              </span>
              <span class="push">Extension unchanged</span>
            </div>
            <div class="rename-table">
              <div class="head"><span>current</span><span></span><span>new</span></div>
              <div class="row" v-for="p in previews" :key="p.file.path">
                <span class="old">{{ p.old }}</span><span class="arrow">→</span><span class="new">{{ p.next }}</span>
              </div>
            </div>
          </div>
          <div class="dialog-footer">
            <span class="note">Renames on disk. Undo with ⌘Z.</span>
            <div class="actions">
              <div class="btn ghost" @click="$emit('close')">Cancel</div>
              <div class="btn accent" @click="rename">Rename {{ files.length }}</div>
            </div>
          </div>
        </div>
      </div>`,
  };

  const CleanupDialog = {
    props: { files: Array, groupLabel: String },
    emits: ['close', 'strip'],
    data() {
      return { exif: true, gps: true, iptc: true, thumbs: false, icc: false, keepCopy: true };
    },
    template: `
      <div class="overlay" @mousedown.self="$emit('close')">
        <div class="dialog" style="width:520px">
          <div class="dialog-head">
            <span class="title">Remove metadata</span>
            <span class="meta">{{ groupLabel }}</span>
            <span class="close" @click="$emit('close')">×</span>
          </div>
          <div class="dialog-body">
            <div style="display:flex;flex-direction:column;gap:5px">
              <div class="fp-section-label">Will be removed</div>
              <div class="md-list">
                <div class="md-row" @click="exif = !exif"><span class="checkbox" :class="{ checked: exif }">✓</span>EXIF — camera, lens, exposure<span class="count">{{ files.length }} files</span></div>
                <div class="md-row" @click="gps = !gps"><span class="checkbox" :class="{ checked: gps }">✓</span>GPS location<span class="count">{{ files.length }} files</span></div>
                <div class="md-row" @click="iptc = !iptc"><span class="checkbox" :class="{ checked: iptc }">✓</span>IPTC — creator, copyright, captions<span class="count">{{ files.length }} files</span></div>
                <div class="md-row" @click="thumbs = !thumbs"><span class="checkbox" :class="{ checked: thumbs }">✓</span>Embedded thumbnails<span class="count">{{ files.length }} files</span></div>
                <div class="md-row" @click="icc = !icc"><span class="checkbox" :class="{ checked: icc }">✓</span>ICC color profile<span class="count danger">affects color</span></div>
              </div>
            </div>
            <div class="hairline"></div>
            <div style="display:flex;flex-direction:column;gap:5px">
              <div class="fp-section-label">Kept</div>
              <div class="md-kept-note">Pixels, orientation, and Retriever's own tags, groups and notes — those live in Retriever's catalog, not in the file.</div>
            </div>
            <div class="md-keep-copy" @click="keepCopy = !keepCopy">
              <span class="checkbox" :class="{ checked: keepCopy }">✓</span>Keep an untouched copy in <span style="font-family:'Geist Mono',ui-monospace,monospace">_originals/</span>
            </div>
          </div>
          <div class="dialog-footer">
            <span class="note">Writes to the files on disk.</span>
            <div class="actions">
              <div class="btn ghost" @click="$emit('close')">Cancel</div>
              <div class="btn danger" @click="$emit('strip', { exif, gps, iptc, thumbs, icc, keepCopy })">Strip {{ files.length }} files</div>
            </div>
          </div>
        </div>
      </div>`,
  };

  const ShortcutsSheet = {
    data() {
      return {
        cols: [
          { label: 'Navigate', rows: [
            ['↑ ↓ ← →', 'move selection'], ['↵ / space', 'open fit-width'], ['esc', 'back to grid'],
            ['⌘T', 'new tab'], ['⌘1–9', 'go to tab'], ['⌃⇥ / ⌃⇧⇥', 'next / previous tab'], ['⌘⌥←', 'parent folder'],
            ['⌘F', 'search filenames'], ['⌘⌥R', 'rescan folder'], ['⌘L', 'filter panel'], ['P', 'compare selected images (2–6)'], ['⌘⇧C', 'contact sheet / browse'],
            ['O', 'open in editor'], ['N', 'add / edit note'],
          ]},
          { label: 'Select & group', rows: [
            ['⌘A', 'select all'], ['⇧click', 'extend'], ['⌘click', 'add / remove'],
            ['⌘G', 'group selection'], ['⌘⇧G', 'ungroup'], ['⌘→', 'expand group'],
            ['⌘←', 'collapse group'], ['⌘⌥G', 'add to group'],
          ]},
          { label: 'Tag & sort', rows: [
            ['1', 'select'], ['2', 'reject'], ['3', 'maybe'], ['4', 'published'], ['5', 'longlist'], ['6', 'shortlist'], ['7', 'finalist'], ['0', 'clear tags'],
            ['⌘⌥1', 'sort by name'], ['⌘⌥2', 'sort by date modified'],
          ]},
          { label: 'Files', rows: [
            ['[ ]', 'rotate ccw / cw'], ['⌘S', 'save rotation to file'], ['⌘R', 'rename…'], ['⌘⇧R', 'mass rename…'], ['⌘D', 'duplicate'],
            ['⌘⌥M', 'move to…'], ['⌘⌥C', 'copy to…'], ['⌘⌫', 'strip metadata'], ['⌘⇧O', 'reveal in Finder'],
          ]},
        ],
      };
    },
    template: `
      <div class="overlay" style="align-items:flex-start;padding-top:10vh">
        <div class="dialog shortcuts-sheet" style="width:880px">
          <div class="shortcuts-head">
            <app-mark :size="17" fill="#e6b422"></app-mark>
            <span class="title">Keyboard shortcuts</span>
            <span class="meta">hold ⌘/ · release to dismiss</span>
            <div class="shortcuts-search"><span>search shortcuts</span></div>
          </div>
          <div class="shortcuts-grid">
            <div class="sc-col" v-for="c in cols" :key="c.label">
              <div class="sc-col-label">{{ c.label }}</div>
              <div class="sc-rows">
                <div class="sc-row" v-for="r in c.rows" :key="r[1]"><span class="sc-key">{{ r[0] }}</span>{{ r[1] }}</div>
              </div>
            </div>
          </div>
          <div class="shortcuts-footer">
            <span>⌘Z undo — covers tag changes and unsaved rotations</span>
            <span class="push">⌘, preferences</span>
          </div>
        </div>
      </div>`,
  };

  // ---------- root app ----------
  const App = {
    components: { AppMark, Toast, NoteField, ContextMenu, FolderContextMenu, RenameDialog, ConfirmDialog, ConflictDialog, TagMenu, FilterPanel, MassRenameDialog, CleanupDialog, ShortcutsSheet },
    setup() {
      const state = reactive({
        tabs: [{ id: uid('tab'), rootDir: null, watching: false, label: 'Untitled', expandedFolders: null, expandedGroups: null, sheet: defaultSheet() }],
        activeTabId: null,
        draggingTabId: null,
        files: reactive(new Map()),
        groups: [],
        noteEditPath: null, // file whose note field was opened from the menu
        noteDrafts: reactive(new Map()), // path -> note text that couldn't be saved
        noteClearDialog: reactive({ open: false, path: null }),
        aspects: reactive(new Map()), // path -> thumbnail width / height
        expandedGroups: reactive(new Set()),
        rotations: reactive({}),
        fileRev: reactive({}), // bumped when a file is rewritten on disk, to bust <img> caches
        selection: [],
        folderFilter: null,
        expandedFolders: reactive(new Set()),
        subfoldersCache: reactive(new Map()),
        imagePreviews: reactive(new Map()),
        gridThumbs: reactive(new Map()),
        staleThumbs: reactive(new Set()), // paths whose gridThumbs entry is out of date
        viewMode: 'grid',
        comparePaths: reactive([]),
        thumbSize: 140,
        search: '',
        sortMode: DEFAULT_SORT.mode,
        sortDir: DEFAULT_SORT.dir,
        // path -> { mode, dir }; the sort last chosen for each folder,
        // restored on navigation and persisted across restarts.
        folderSorts: reactive(new Map()),
        filterPanelOpen: false,
        filters: reactive({
          tags: new Set(), tagMatch: 'any', types: new Set(),
          groupState: '', tagState: '', includeSubfolders: false,
        }),
        contextMenu: reactive({ open: false, x: 0, y: 0, targetPath: null, isGroup: false, groupId: null }),
        folderContextMenu: reactive({ open: false, x: 0, y: 0, targetPath: null }),
        folderRenameDialog: reactive({ open: false, path: null }),
        conflictPrompt: reactive({ open: false, name: '', destName: '', remaining: 0, mode: 'move' }),
        fileRenameDialog: reactive({ open: false, path: null }),
        folderDeleteDialog: reactive({ open: false, path: null }),
        fileDeleteDialog: reactive({ open: false, paths: [] }),
        openEditorDialog: reactive({ open: false, paths: [] }),
        tagMenu: reactive({ open: false, x: 0, y: 0 }),
        renameDialogOpen: false,
        cleanupDialogOpen: false,
        shortcutsHeld: false,
        inlineRenamePath: null,
        inlineRenameValue: '',
        indexing: reactive({ active: false, seen: 0 }),
        sheetExport: reactive({ active: false, stage: '', loaded: 0, total: 0 }),
        permissionDenied: reactive({ active: false, path: '', message: '' }),
        receipt: reactive({ line1: 'fsevents · —', line2: '', amber: false }),
        toastMessage: '',
        toastKind: 'success',
        undoStack: [],
        newPaths: reactive(new Set()), // files that just appeared, for the "new" ring
        hasIndexedOnce: false,
      });

      let toastTimer = null;
      function toast(msg, kind = 'success') {
        state.toastMessage = msg;
        state.toastKind = kind;
        clearTimeout(toastTimer);
        toastTimer = setTimeout(() => { state.toastMessage = ''; }, 2600);
      }

      const activeTab = computed(() => state.tabs.find((t) => t.id === state.activeTabId) || state.tabs[0]);
      const watchingCount = computed(() => state.tabs.filter((t) => t.watching).length);

      state.homeDir = '';
      window.retriever.getHomeDir().then((d) => { state.homeDir = d; });
      function shortenPath(p) {
        if (!p) return '';
        return state.homeDir && p.startsWith(state.homeDir) ? '~' + p.slice(state.homeDir.length) : p;
      }

      // ---------- fs event handling ----------
      // Chokidar's initial scan can emit thousands of 'add' events back to
      // back (a whole library, not just live changes). Applying each one as
      // its own reactive mutation + Vue re-render is what makes that hang the
      // renderer, so incoming events are queued and applied in one batch per
      // tick instead of one Vue update per file.
      let eventQueue = [];
      let flushScheduled = false;
      let watchId = null; // of the current watch; events of any other are stale
      let scanning = false; // from the start of a watch until its 'ready', seeded or not
      const pendingRenames = new Map(); // old path -> new path, for renames we initiated
      function queueFsEvent(evt) {
        if (evt.watchId && evt.watchId !== watchId) return;
        eventQueue.push(evt);
        if (!flushScheduled) {
          flushScheduled = true;
          // The initial scan emits thousands of events and every flush
          // re-derives the whole grid, so batch coarser while indexing.
          setTimeout(flushFsEvents, scanning ? 300 : 50);
        }
      }
      // Drops whatever the previous watch still had queued and points the single
      // watcher in main at rootDir.
      function startWatch(rootDir) {
        eventQueue = [];
        scanning = true;
        watchId = uid('watch');
        return window.retriever.watchFolder(rootDir, watchId);
      }
      function flushFsEvents() {
        flushScheduled = false;
        const batch = eventQueue;
        eventQueue = [];
        const counts = { added: 0, removed: 0, lost: 0, moved: 0 };
        let errored = false;
        const fresh = [];
        const gone = new Set();
        const lost = new Set();
        for (const evt of batch) {
          if (evt.type === 'error') errored = true;
          applyFsEvent(evt, counts, fresh, gone, lost);
        }
        if (gone.size) forgetDeleted(gone);
        // A rename is 'lost', then 'moved' once the file was hashed: leave the
        // selection and viewer alone until then, so they can follow the file.
        if (lost.size) setTimeout(forgetDeleted, 1000, lost);
        if (fresh.length) {
          for (const p of fresh) state.newPaths.add(p);
          setTimeout(() => { for (const p of fresh) state.newPaths.delete(p); }, 3000);
        }
        if (errored) return; // error event already set the receipt directly
        const parts = [];
        const renamed = Math.min(counts.lost, counts.moved);
        const lostOnly = counts.lost - renamed;
        const movedOnly = counts.moved - renamed;
        if (counts.added) parts.push(`+${counts.added} added`);
        if (counts.removed) parts.push(`−${counts.removed} removed`);
        if (renamed) parts.push(`${renamed} renamed`);
        if (lostOnly) parts.push(`−${lostOnly} moved`);
        if (movedOnly) parts.push(`+${movedOnly} moved`);
        if (parts.length) {
          state.receipt.line1 = 'fsevents · just now';
          state.receipt.line2 = parts.join(' · ');
          state.receipt.amber = false;
        }
      }
      // ---------- per-root snapshot cache (instant repaint on tab switch) ----------
      // Kept outside `state` deliberately, so activateTab()'s clear doesn't
      // wipe it — a lightweight {path,size,mtimeMs} listing per watched root,
      // used to paint the grid immediately from memory instead of waiting on
      // a fresh chokidar scan every time a tab is revisited. Persisted for
      // the active tab via saveSession/restoreSession below.
      const tabSnapshots = new Map(); // rootDir -> [{path, size, mtimeMs}]
      function snapshotCurrentTab(tab = activeTab.value) {
        if (!tab || !tab.rootDir) return;
        tab.expandedFolders = Array.from(state.expandedFolders);
        tab.expandedGroups = Array.from(state.expandedGroups);
        if (state.files.size === 0 && scanning) return; // not listed yet
        tabSnapshots.set(tab.rootDir, Array.from(state.files.values(), (f) => ({ path: f.path, size: f.size, mtimeMs: f.mtimeMs })));
      }
      // While a scan seeded from a snapshot is in flight: seededPaths is
      // every path the snapshot claimed existed, confirmedPaths is the
      // subset chokidar has actually re-confirmed so far. On 'ready',
      // anything seeded-but-unconfirmed is gone from disk and gets dropped.
      let seededPaths = null;
      let confirmedPaths = null;

      // Tags/groups live only in the sqlite catalog, not on disk — the
      // watcher reports every file as a plain untagged fs entry. This holds
      // the catalog's { path: [tagNames] } so newly-seen tiles start with
      // their saved tags, loaded once per watch instead of per file.
      let persistedTags = {};
      function applyPersistedTags() {
        for (const [p, f] of state.files) {
          const t = persistedTags[p];
          if (t && t.length && f.tags.length === 0) f.tags = [...t];
        }
      }
      async function hydrateTags() {
        try {
          persistedTags = (await window.retriever.getAllTags()) || {};
        } catch {
          persistedTags = {};
        }
        applyPersistedTags();
      }

      async function hydrateGroups() {
        try {
          state.groups = (await window.retriever.getAllGroups()) || [];
        } catch {
          state.groups = [];
        }
      }
      // sqlite can reuse a deleted group's id, so no tab may keep it expanded.
      function forgetExpansion(gid) {
        state.expandedGroups.delete(gid);
        for (const t of state.tabs) if (t.expandedGroups) t.expandedGroups = t.expandedGroups.filter((id) => id !== gid);
      }
      async function reloadGroups() {
        const before = state.groups.map((g) => g.id);
        await hydrateGroups();
        const kept = new Set(state.groups.map((g) => g.id));
        for (const id of before) if (!kept.has(id)) forgetExpansion(id);
      }

      // ---------- notes ----------
      function noteOf(p) {
        const f = state.files.get(p);
        return (f && f.note) || '';
      }
      function setFileNote(p, note) {
        const f = state.files.get(p);
        if (f) f.note = note;
      }
      // A note belongs to a single image: not to a multi-selection, and not to
      // the cover of a collapsed group standing in for its members.
      function canNote(p) {
        if (!p || state.selection.length > 1) return false;
        return !state.groups.some((g) => groupCover(g) === p && !state.expandedGroups.has(g.id));
      }
      // Notes at their last known locations, so that tiles painted from a
      // snapshot have them before the scan gets there. Newer events win.
      async function hydrateNotes() {
        try {
          const all = await window.retriever.getAllNotes();
          for (const [p, f] of state.files) {
            if (f.note === undefined && all[p]) f.note = all[p];
          }
        } catch { /* the scan reports them too */ }
      }
      // Where files that left state.files went, for a note still being typed:
      // path -> { size, mtimeMs, at, movedTo }.
      const departed = new Map();
      function noteDeparture(p, movedTo) {
        const f = state.files.get(p);
        if (f) departed.set(p, { size: f.size, mtimeMs: f.mtimeMs, at: Date.now(), movedTo });
        else if (movedTo && departed.has(p)) departed.get(p).movedTo = movedTo;
      }
      // The current path of a file. A rename outside the app can show up as a
      // removal and an unrelated add, in either order, so give it some time.
      async function locateFile(p) {
        for (let tries = 0; tries < 20; tries += 1) {
          const f = state.files.get(p);
          const gone = departed.get(p);
          if (f || !gone) return p;
          if (gone.movedTo) return locateFile(gone.movedTo);
          const same = allFiles.value.filter((o) => o.addedAt > gone.at - 1000 && o.size === gone.size && o.mtimeMs === gone.mtimeMs);
          if (same.length === 1) return same[0].path;
          await new Promise((resolve) => setTimeout(resolve, 250));
        }
        return p;
      }
      // Saves run in order, so that the last text typed wins.
      // Resolves with the stored text, or null if saving failed.
      let noteSaves = Promise.resolve();
      function saveNote(p, body) {
        const result = noteSaves.then(() => writeNote(p, body));
        noteSaves = result;
        return result;
      }
      async function writeNote(from, body) {
        try {
          const p = await locateFile(from);
          const note = await window.retriever.setNote(p, body);
          flushFsEvents(); // events sent before this reply must not undo it
          setFileNote(p, note);
          state.noteDrafts.delete(from);
          state.noteDrafts.delete(p);
          return note;
        } catch (e) {
          state.noteDrafts.set(from, body);
          toast(`Couldn’t save the note: ${e.message}`, 'error');
          return null;
        }
      }
      function closeNote(p) {
        state.noteDrafts.delete(p);
        if (state.noteEditPath === p) state.noteEditPath = null;
      }
      function editNote(p) {
        if (state.viewMode === 'sheet' || compareMode.value || !canNote(p)) return;
        state.noteEditPath = p;
        selectSingle(p);
      }
      function commitNoteClear() {
        const p = state.noteClearDialog.path;
        state.noteClearDialog.open = false;
        saveNote(p, '');
      }
      function showNoteField(p) {
        return canNote(p) && !!(noteOf(p) || state.noteEditPath === p || state.noteDrafts.has(p));
      }
      function onThumbLoad(p, e) {
        const { naturalWidth: w, naturalHeight: h } = e.target;
        if (w && h) state.aspects.set(p, w / h);
      }
      // Pins the dot to the corner of the picture itself, which `contain` leaves
      // smaller than its cell; a quarter turn swaps its visible sides.
      function noteDotStyle(p) {
        const ar = state.aspects.get(p) || 1;
        const w = `min(100cqw, 100cqh * ${ar})`;
        const h = `min(100cqh, 100cqw / ${ar})`;
        const sideways = (state.rotations[p] || 0) % 180 !== 0;
        return {
          top: `calc(50% - ${sideways ? w : h} / 2 + 4px)`,
          right: `calc(50% - ${sideways ? h : w} / 2 + 4px)`,
        };
      }

      // Takes a Set, so that a batch filters the selection only once.
      function forgetDeleted(gone) {
        for (const p of gone) if (state.files.has(p)) gone.delete(p); // back again
        for (const p of gone) dropFromCompare(p);
        const viewing = state.viewMode === 'viewer' && gone.has(activePath.value);
        state.selection = state.selection.filter((p) => !gone.has(p));
        if (viewing && !compareMode.value) backToGrid();
      }
      // Carries whatever is kept by path over to a file's new one.
      function followRename(from, to) {
        noteDeparture(from, to);
        // Group members are listed by path, so follow the file or it drops out of its group.
        for (const g of state.groups) {
          const m = g.memberPaths.indexOf(from);
          if (m !== -1) g.memberPaths[m] = to;
          if (g.keyPath === from) g.keyPath = to;
        }
        for (const list of [state.selection, ...state.tabs.map((t) => t.sheet.selected)]) {
          const i = list.indexOf(from);
          if (i !== -1) list[i] = to;
        }
        renameInCompare(from, to);
        if (state.noteEditPath === from) state.noteEditPath = to;
        if (state.noteDrafts.has(from)) {
          state.noteDrafts.set(to, state.noteDrafts.get(from));
          state.noteDrafts.delete(from);
        }
        if (state.rotations[from]) state.rotations[to] = state.rotations[from];
        delete state.rotations[from];
        for (const a of state.undoStack) if (a.path === from) a.path = to;
      }
      // A file is no longer at p: follows it if the app renamed it, else adds it to `missing`.
      function followOrDrop(p, missing) {
        const renamedTo = pendingRenames.get(p);
        pendingRenames.delete(p);
        if (renamedTo) followRename(p, renamedTo); else missing.add(p);
      }
      // Only the case of a path changed. Carries what points at the old spelling
      // over to the new one, then restarts the watcher, which goes on reporting
      // the old names otherwise.
      function applyRecase(from, to) {
        pendingRenames.delete(from);
        followRename(from, to);
        const f = state.files.get(from);
        if (f) {
          state.files.delete(from);
          Object.assign(f, { path: to, name: basename(to), dir: dirname(to) });
          state.files.set(to, f);
        }
        if (persistedTags[from]) { persistedTags[to] = persistedTags[from]; delete persistedTags[from]; }
        // The folders above it may be what was renamed.
        const folder = (p) => (p && from.toLowerCase().startsWith(p.toLowerCase() + '/') ? to.slice(0, p.length) : p);
        recaseFolders(folder);
        scheduleResync();
      }
      function recaseFolders(rename) {
        for (const t of state.tabs) {
          if (!t.rootDir) continue;
          t.rootDir = rename(t.rootDir);
          t.folderFilter = rename(t.folderFilter || t.rootDir);
          t.label = basename(t.folderFilter) || t.folderFilter;
          if (t.expandedFolders) t.expandedFolders = t.expandedFolders.map((p) => rename(p));
        }
        for (const [p, sort] of [...state.folderSorts]) {
          if (rename(p) === p) continue;
          state.folderSorts.delete(p);
          state.folderSorts.set(rename(p), sort);
        }
        const expanded = Array.from(state.expandedFolders, rename);
        state.expandedFolders.clear();
        for (const p of expanded) state.expandedFolders.add(p);
        const next = rename(state.folderFilter);
        if (next !== state.folderFilter) selectFolder(next);
        saveSession();
      }
      // Once per burst: a folder's rename reports every file in it.
      let resyncTimer = null;
      function scheduleResync() {
        clearTimeout(resyncTimer);
        resyncTimer = setTimeout(resyncWatch, 500);
      }
      // Rescans behind the current view: what is listed stays up until 'ready'
      // drops whatever the scan didn't confirm.
      async function resyncWatch() {
        const tab = activeTab.value;
        if (!tab || !tab.rootDir) return;
        flushFsEvents();
        const watching = startWatch(tab.rootDir);
        seededPaths = new Set(state.files.keys());
        confirmedPaths = new Set();
        // Not cleared: tree nodes load their subfolders only when created.
        for (const dir of [...state.subfoldersCache.keys()]) {
          window.retriever.listSubfolders(dir).then((list) => state.subfoldersCache.set(dir, list));
        }
        await watching;
        hydrateTags();
        hydrateGroups();
      }

      // `fresh` collects files that appeared live, as opposed to in a scan;
      // `gone` those that were deleted, `lost` those that may have been renamed.
      function applyFsEvent(evt, counts, fresh, gone, lost) {
        if (evt.type === 'added') {
          if (!isImagePath(evt.filePath)) return;
          const already = state.files.get(evt.filePath);
          if (seededPaths && seededPaths.has(evt.filePath)) {
            confirmedPaths.add(evt.filePath);
            if (already) {
              if (already.mtimeMs !== evt.mtimeMs) onFileChanged(evt.filePath); // edited while unwatched
              already.size = evt.size;
              already.mtimeMs = evt.mtimeMs;
              already.tags = [...evt.tags];
              setFileNote(evt.filePath, evt.note);
              return; // just a background re-confirmation of a snapshot-seeded tile
            }
          }
          if (!state.hasIndexedOnce && !state.indexing.active) { state.indexing.active = true; state.indexing.seen = 0; }
          state.indexing.seen += 1;
          if (evt.tags.length) persistedTags[evt.filePath] = [...evt.tags]; else delete persistedTags[evt.filePath];
          state.files.set(evt.filePath, {
            path: evt.filePath, name: basename(evt.filePath), dir: dirname(evt.filePath),
            tags: [...evt.tags],
            addedAt: Date.now(),
            info: null, dims: null, size: evt.size, mtimeMs: evt.mtimeMs,
          });
          setFileNote(evt.filePath, evt.note);
          if (!scanning) {
            fresh.push(evt.filePath);
            if (state.gridThumbs.has(evt.filePath)) onFileChanged(evt.filePath); // replaced
          }
          counts.added += 1;
        } else if (evt.type === 'changed') {
          const f = state.files.get(evt.filePath);
          if (f) { f.size = evt.size; f.mtimeMs = evt.mtimeMs; onFileChanged(evt.filePath); }
        } else if (evt.type === 'tags') {
          if (evt.tags.length) persistedTags[evt.filePath] = [...evt.tags]; else delete persistedTags[evt.filePath];
          const f = state.files.get(evt.filePath);
          if (f) f.tags = [...evt.tags];
        } else if (evt.type === 'groups') {
          reloadGroups();
        } else if (evt.type === 'note') {
          setFileNote(evt.filePath, evt.note);
        } else if (evt.type === 'removed' || evt.type === 'lost') {
          // 'lost' is a tracked file: the catalog keeps its row in case it was
          // moved, but either way it's gone from here, so the tile goes too.
          noteDeparture(evt.filePath);
          state.files.delete(evt.filePath);
          followOrDrop(evt.filePath, evt.type === 'lost' ? lost : gone);
          counts[evt.type] += 1;
        } else if (evt.type === 'recased') {
          applyRecase(evt.from, evt.to);
        } else if (evt.type === 'moved') {
          if (confirmedPaths) confirmedPaths.add(evt.filePath); // re-confirms a seeded tile, like 'added'
          const prev = state.files.get(evt.from);
          const known = prev || state.files.get(evt.filePath); // the new path's 'added' can come first
          if (!known && !scanning && !departed.has(evt.from)) fresh.push(evt.filePath);
          const meta = known || { path: evt.filePath, tags: [], addedAt: Date.now(), info: null, dims: null };
          followRename(evt.from, evt.filePath);
          state.files.delete(evt.from);
          meta.path = evt.filePath;
          meta.name = basename(evt.filePath);
          meta.dir = dirname(evt.filePath);
          meta.size = evt.size;
          meta.mtimeMs = evt.mtimeMs;
          // A fresh scan has no entry for the old path, and the tag snapshot
          // (persistedTags) was read before the row was re-attached — so take
          // the tags the main process just read from the db.
          meta.tags = [...evt.tags];
          if (evt.tags.length) persistedTags[evt.filePath] = [...evt.tags];
          state.files.set(evt.filePath, meta);
          setFileNote(evt.filePath, evt.note);
          counts.moved += 1;
        } else if (evt.type === 'ready') {
          scanning = false;
          state.indexing.active = false;
          state.hasIndexedOnce = true;
          applyPersistedTags(); // catch files that landed before hydrateTags resolved
          if (seededPaths) {
            for (const p of seededPaths) {
              if (confirmedPaths.has(p)) continue;
              noteDeparture(p);
              if (state.files.delete(p)) followOrDrop(p, gone);
            }
            seededPaths = null;
            confirmedPaths = null;
          }
          snapshotCurrentTab();
        } else if (evt.type === 'error') {
          state.permissionDenied.active = /EACCES|EPERM|permission/i.test(evt.message || evt.code || '');
          state.permissionDenied.path = activeTab.value.rootDir || '';
          state.permissionDenied.message = evt.message || 'Permission denied';
          state.receipt.amber = true;
          state.receipt.line1 = 'fsevents · error';
          state.receipt.line2 = evt.code || 'watch failed';
        }
      }
      window.retriever.onFsEvent(queueFsEvent);
      window.retriever.onExportContactSheetProgress((progress) => {
        Object.assign(state.sheetExport, progress);
      });

      async function beginWatch(rootDir) {
        const watching = startWatch(rootDir);
        seededPaths = null;
        confirmedPaths = null;
        state.files.clear();
        state.groups = [];
        state.expandedGroups.clear();
        state.selection = [];
        state.expandedFolders.clear();
        state.subfoldersCache.clear();
        state.viewMode = 'grid';
        state.permissionDenied.active = false;
        state.indexing.active = true;
        state.indexing.seen = 0;
        state.hasIndexedOnce = false;
        for (const t of state.tabs) t.watching = false;
        const tab = activeTab.value;
        tab.rootDir = rootDir;
        tab.expandedFolders = null;
        tab.expandedGroups = null;
        tab.watching = true;
        tab.label = basename(rootDir) || rootDir;
        tab.sheet = defaultSheet();
        selectFolder(rootDir);
        await watching;
        hydrateTags();
        hydrateGroups();
      }

      async function chooseFolder() {
        const dir = await window.retriever.chooseFolder();
        if (dir) await beginWatch(dir);
      }
      // Steps up one level. Inside the watched root that only moves the folder
      // filter; above it, the parent becomes the new watched root.
      async function openParentFolder() {
        const current = state.folderFilter;
        const parent = current && dirname(current);
        if (!parent || state.viewMode !== 'grid') return;
        if (current !== activeTab.value.rootDir) {
          state.selection = [];
          selectFolder(parent);
          return;
        }
        await beginWatch(parent);
      }
      async function useDefaultFolder() {
        const dir = (state.homeDir || await window.retriever.getHomeDir()) + '/Pictures';
        await beginWatch(dir);
      }

      // ---------- derived collections ----------
      const groupMembership = computed(() => {
        const m = new Map();
        for (const g of state.groups) for (const p of g.memberPaths) m.set(p, g.id);
        return m;
      });
      const groupById = computed(() => new Map(state.groups.map((g) => [g.id, g])));
      const groupByKey = computed(() => new Map(state.groups.map((g) => [groupCover(g), g])));

      const allFiles = computed(() => Array.from(state.files.values()));

      // Files in the folder currently being browsed (respecting the
      // include-subfolders toggle) — tag/type counts reflect this, not the whole root.
      const folderFiles = computed(() => {
        if (!state.folderFilter) return allFiles.value;
        return allFiles.value.filter((f) => f.dir === state.folderFilter ||
          (state.filters.includeSubfolders && f.dir.startsWith(state.folderFilter + '/')));
      });

      const tagCounts = computed(() => {
        const c = Object.fromEntries(TAGS.map((t) => [t.name, 0]));
        for (const f of folderFiles.value) for (const t of f.tags) if (c[t] !== undefined) c[t] += 1;
        return c;
      });
      const taggedCount = computed(() => folderFiles.value.reduce((n, f) => n + (f.tags.length ? 1 : 0), 0));
      const tagStateRows = computed(() => [
        { name: 'tagged', count: taggedCount.value },
        { name: 'untagged', count: folderFiles.value.length - taggedCount.value },
      ]);
      // "untagged" and a specific tag can't both match, so the last one picked wins.
      const toggleTagState = (name) => {
        state.filters.tagState = state.filters.tagState === name ? '' : name;
        if (state.filters.tagState === 'untagged') state.filters.tags.clear();
      };
      watch(() => state.filters.tags.size, (n) => {
        if (n && state.filters.tagState === 'untagged') state.filters.tagState = '';
      });
      // "grouped" counts groups (one tile each), "ungrouped" counts images.
      const groupStateRows = computed(() => {
        const groups = new Set();
        let ungrouped = 0;
        for (const f of folderFiles.value) {
          const gid = groupMembership.value.get(f.path);
          if (gid) groups.add(gid); else ungrouped += 1;
        }
        return [{ name: 'grouped', count: groups.size }, { name: 'ungrouped', count: ungrouped }];
      });
      const toggleGroupState = (name) => {
        state.filters.groupState = state.filters.groupState === name ? '' : name;
      };
      const typeCounts = computed(() => {
        const c = {};
        for (const f of folderFiles.value) { const e = fileType(f.path); if (e) c[e] = (c[e] || 0) + 1; }
        return c;
      });

      // One shared Collator: String.prototype.localeCompare builds locale
      // machinery per call, which dominates sorting tens of thousands of names.
      const nameCollator = new Intl.Collator();
      // The folder's files in order, before filtering, so that typing a search
      // never sorts. Keys are read once per file: comparing through Vue's proxies
      // costs more than the comparison itself.
      const sortedFolderFiles = computed(() => {
        const byName = state.sortMode === 'name';
        const dir = state.sortDir === 'asc' ? 1 : -1;
        const keyed = folderFiles.value.map((file) => ({ file, key: byName ? file.name : file.mtimeMs }));
        keyed.sort(byName
          ? (a, b) => nameCollator.compare(a.key, b.key) * dir
          : (a, b) => (a.key - b.key) * dir);
        return keyed.map((k) => k.file);
      });
      const lowerNames = computed(() => sortedFolderFiles.value.map((f) => f.name.toLowerCase()));

      // What the grid is filtered by; follows the search box once typing pauses.
      const searchQuery = ref('');
      let searchTimer = null;
      watch(() => state.search, (text) => {
        const q = text.trim().toLowerCase();
        clearTimeout(searchTimer);
        if (!q) searchQuery.value = '';
        else searchTimer = setTimeout(() => { searchQuery.value = q; }, 120);
      });

      const sortedFiles = computed(() => {
        let list = sortedFolderFiles.value;
        if (searchQuery.value) {
          const q = searchQuery.value;
          const names = lowerNames.value;
          list = list.filter((_, i) => names[i].includes(q));
        }
        if (state.filters.types.size) list = list.filter((f) => state.filters.types.has(fileType(f.path)));
        if (state.filters.tags.size) {
          list = list.filter((f) => state.filters.tagMatch === 'all'
            ? [...state.filters.tags].every((t) => f.tags.includes(t))
            : [...state.filters.tags].some((t) => f.tags.includes(t)));
        }
        if (state.filters.tagState) {
          const wantTagged = state.filters.tagState === 'tagged';
          list = list.filter((f) => f.tags.length > 0 === wantTagged);
        }
        if (state.filters.groupState) {
          const wantGrouped = state.filters.groupState === 'grouped';
          list = list.filter((f) => groupMembership.value.has(f.path) === wantGrouped);
        }
        return list;
      });

      // Tiles ask "is this selected?" for every mounted cell on every render;
      // a Set makes that O(1) instead of scanning the selection each time.
      const selectionSet = computed(() => new Set(state.selection));

      // The key file, or another member while the group still lists a deleted one.
      function groupCover(g) {
        return state.files.has(g.keyPath) ? g.keyPath : g.memberPaths.find((p) => state.files.has(p)) || g.keyPath;
      }
      const gridEntries = computed(() => {
        const entries = [];
        const seen = new Set();
        for (const f of sortedFiles.value) {
          const gid = groupMembership.value.get(f.path);
          if (gid) {
            if (seen.has(gid)) continue;
            seen.add(gid);
            const g = groupById.value.get(gid);
            // An expanded group stays at the slot of its first member and
            // renders as a gold box spanning as many columns as it has members.
            const expanded = state.expandedGroups.has(gid);
            const members = expanded ? g.memberPaths.filter((p) => state.files.get(p)) : null;
            // A collapsed group's cover is a mosaic of up to four members, key file first.
            const cover = groupCover(g);
            const coverPaths = expanded ? null
              : [cover, ...g.memberPaths.filter((p) => p !== cover && state.files.has(p))].slice(0, 4);
            const count = g.memberPaths.filter((p) => state.files.has(p)).length;
            entries.push({ type: 'group', group: g, cover, coverPaths, expanded, members, count });
          } else {
            entries.push({ type: 'file', file: f });
          }
        }
        return entries;
      });

      const expandedGroupList = computed(() => state.groups.filter((g) => state.expandedGroups.has(g.id)));

      // ---------- grid virtualization ----------
      // Folders with tens of thousands of files used to hang the renderer by
      // mounting one Vue-reactive tile per file. Instead we mount only the
      // rows overlapping the scroll viewport (plus overscan) and keep the
      // rest of the grid's height alive with a single sizer element placed
      // at the true last row/column via CSS grid explicit placement — the
      // scrollbar and scroll math behave exactly as if every tile existed.
      const GRID_OVERSCAN_ROWS = 4;
      const gridAreaEl = ref(null);
      const gridScrollTop = ref(0);
      const gridViewportHeight = ref(600);
      const tileRowExtra = ref(30); // measured: tile height beyond the thumbnail itself
      let gridScrollQueued = false;
      function onGridScroll(e) {
        if (gridScrollQueued) return;
        gridScrollQueued = true;
        requestAnimationFrame(() => {
          gridScrollQueued = false;
          if (gridAreaEl.value) gridScrollTop.value = gridAreaEl.value.scrollTop;
        });
      }
      function measureTileRowExtra() {
        const tile = document.querySelector('.tile-grid > .tile');
        if (!tile || !tile.lastElementChild) return;
        // Content height, not offsetHeight: the tile is stretched to the row,
        // which would feed the group-box bonus back into the measurement.
        const last = tile.lastElementChild;
        const extra = Math.ceil(last.getBoundingClientRect().bottom - tile.firstElementChild.getBoundingClientRect().top) - state.thumbSize;
        if (extra > 0 && Math.abs(extra - tileRowExtra.value) > 1) tileRowExtra.value = extra;
      }
      // An expanded group box hangs its action row and top padding above the
      // thumbnails; plain tiles get matching top padding (.has-group-box) so
      // all thumbnail top edges line up, and only the row the group starts on
      // grows by GROUP_BOX_EXTRA; other rows keep the base height.
      const GROUP_BOX_EXTRA = 48;
      const gridRowHeight = computed(() => state.thumbSize + tileRowExtra.value);
      const gridRowStride = computed(() => gridRowHeight.value + 16); // 16 = .tile-grid row gap
      // Places every entry on the grid: plain tiles take one cell, an expanded
      // group takes min(members, GRID_COLS) columns and enough rows to wrap.
      const gridLayout = computed(() => {
        const list = gridEntries.value;
        const rows = new Array(list.length), cols = new Array(list.length), cs = new Array(list.length), rs = new Array(list.length);
        let row = 0, col = 0;
        for (let i = 0; i < list.length; i++) {
          const e = list[i];
          let c = 1, r = 1;
          if (e.expanded) { c = Math.max(1, Math.min(e.members.length, GRID_COLS)); r = Math.max(1, Math.ceil(e.members.length / GRID_COLS)); }
          if (col + c > GRID_COLS) { row++; col = 0; }
          rows[i] = row; cols[i] = col; cs[i] = c; rs[i] = r;
          if (r > 1) { row += r; col = 0; } else { col += c; if (col >= GRID_COLS) { row++; col = 0; } }
        }
        return { rows, cols, cs, rs, total: col > 0 ? row + 1 : row };
      });
      const gridTotalRows = computed(() => gridLayout.value.total);
      // Sorted rows that carry the group-box bonus (the row each expanded group
      // starts on), each listed once even when several groups share it.
      const boxRowSet = computed(() => {
        const { rows } = gridLayout.value;
        return new Set(rows.filter((_, i) => gridEntries.value[i].expanded));
      });
      const boxRows = computed(() => [...boxRowSet.value]);
      const gridRowTemplate = computed(() => {
        const h = gridRowHeight.value, parts = [];
        let prev = 0;
        for (const r of boxRows.value) {
          if (r > prev) parts.push(`repeat(${r - prev}, ${h}px)`);
          parts.push(`${h + GROUP_BOX_EXTRA}px`);
          prev = r + 1;
        }
        if (gridTotalRows.value > prev) parts.push(`repeat(${gridTotalRows.value - prev}, ${h}px)`);
        return parts.join(' ');
      });
      function gridRowTop(row) {
        let n = 0;
        for (const r of boxRows.value) { if (r < row) n++; else break; }
        return row * gridRowStride.value + n * GROUP_BOX_EXTRA;
      }
      // Conservative bounds: extras only push rows further down, so dividing
      // by the plain stride over-estimates the row and subtracting every extra under-estimates it.
      const gridStartRow = computed(() => Math.max(0, Math.floor((gridScrollTop.value - boxRows.value.length * GROUP_BOX_EXTRA) / gridRowStride.value) - GRID_OVERSCAN_ROWS));
      const gridEndRow = computed(() => Math.min(
        gridTotalRows.value,
        Math.ceil((gridScrollTop.value + gridViewportHeight.value) / gridRowStride.value) + GRID_OVERSCAN_ROWS,
      ));
      const gridStartIndex = computed(() => {
        const { rows, rs } = gridLayout.value;
        let lo = 0, hi = rows.length;
        while (lo < hi) { const mid = (lo + hi) >> 1; if (rows[mid] + rs[mid] > gridStartRow.value) hi = mid; else lo = mid + 1; }
        return lo;
      });
      const renderedEntries = computed(() => {
        const { rows } = gridLayout.value;
        let end = gridStartIndex.value;
        while (end < rows.length && rows[end] < gridEndRow.value) end++;
        return gridEntries.value.slice(gridStartIndex.value, end);
      });
      function rowHasBox(offset) {
        return boxRowSet.value.has(gridLayout.value.rows[gridStartIndex.value + offset]);
      }
      function tileGridPosition(offset) {
        const idx = gridStartIndex.value + offset;
        const { rows, cols, cs, rs } = gridLayout.value;
        return { gridColumn: `${cols[idx] + 1} / span ${cs[idx]}`, gridRow: `${rows[idx] + 1} / span ${rs[idx]}` };
      }

      function ensureRowVisible(path) {
        let idx = gridEntries.value.findIndex((e) => (e.type === 'file' ? e.file.path : e.cover) === path);
        if (idx === -1) idx = gridEntries.value.findIndex((e) => e.expanded && e.members.includes(path));
        if (idx === -1 || !gridAreaEl.value) return;
        const row = gridLayout.value.rows[idx];
        const top = gridRowTop(row);
        const bottom = top + gridRowHeight.value + (boxRowSet.value.has(row) ? GROUP_BOX_EXTRA : 0);
        const el = gridAreaEl.value;
        if (top < el.scrollTop) el.scrollTop = Math.max(0, top - 8);
        else if (bottom > el.scrollTop + el.clientHeight) el.scrollTop = bottom - el.clientHeight + 8;
      }

      let gridResizeObserver = null;
      // Set when leaving the viewer/sheet for the grid (not when a folder or
      // tab switch resets the view) so the remounted .grid-area returns to
      // the offset the user left it at; gridScrollTop still holds it.
      let restoreGridScroll = false;

      const navOrder = computed(() => {
        const order = [];
        for (const e of gridEntries.value) {
          if (e.expanded) for (const p of e.members) order.push(p);
          else order.push(e.type === 'group' ? e.cover : e.file.path);
        }
        return order;
      });

      // The filmstrip mounts one DOM cell (plus, for tracked files, an
      // async previewSrc/loadImagePreview call) per entry. Unlike the main
      // grid it isn't scroll-virtualized, so unbounded `navOrder` here
      // reintroduces exactly the whole-folder-freeze bug the grid's
      // renderedEntries virtualization above was built to fix — a large
      // folder (e.g. ~/Pictures) opened into the viewer would hang the
      // renderer with no way back to the grid. Window it around the
      // active file instead of rendering every entry.
      const FILMSTRIP_WINDOW = 300;
      const filmstripOrder = computed(() => {
        const order = navOrder.value;
        if (order.length <= FILMSTRIP_WINDOW) return order;
        const half = Math.floor(FILMSTRIP_WINDOW / 2);
        const i = Math.max(0, order.indexOf(activePath.value));
        let start = Math.max(0, i - half);
        const end = Math.min(order.length, start + FILMSTRIP_WINDOW);
        start = Math.max(0, end - FILMSTRIP_WINDOW);
        return order.slice(start, end);
      });

      const activePath = computed(() => state.selection[state.selection.length - 1] || null);
      const activeFile = computed(() => (activePath.value ? state.files.get(activePath.value) : null));
      const activeGroupId = computed(() => (activePath.value ? groupMembership.value.get(activePath.value) : null));

      const hasActiveFilters = computed(() => !!(
        state.filters.tags.size || state.filters.types.size || state.search.trim()
        || state.filters.tagState || state.filters.groupState
      ));

      const systemState = computed(() => {
        if (!activeTab.value.watching) return 'no-folder';
        if (state.permissionDenied.active) return 'permission-denied';
        if (state.indexing.active) return 'indexing';
        if (state.files.size === 0) return 'no-photos';
        if (sortedFiles.value.length === 0) {
          if (hasActiveFilters.value) return 'filtered-empty';
          // Browsing into a folder whose photos all live in subfolders isn't
          // a filter problem — show the subfolder tiles instead of implying
          // something needs to be cleared.
          if (subfolderEntries.value.length) return null;
          return 'empty-folder';
        }
        return null;
      });

      // ---------- selection ----------
      // Fixed end of a shift+arrow range; the moving end is the last selection entry.
      let selectionAnchor = null;
      function selectSingle(p) { state.selection = [p]; selectionAnchor = p; }
      function selectToggle(p) {
        selectionAnchor = p;
        const i = state.selection.indexOf(p);
        if (i === -1) state.selection.push(p); else state.selection.splice(i, 1);
      }
      function selectRange(p) {
        const order = navOrder.value;
        const last = state.selection[state.selection.length - 1];
        const a = order.indexOf(last);
        const b = order.indexOf(p);
        if (a === -1 || b === -1) { selectSingle(p); return; }
        const [lo, hi] = a < b ? [a, b] : [b, a];
        state.selection = order.slice(lo, hi + 1);
      }
      function onTileClick(e, p) {
        if (e.metaKey) selectToggle(p);
        else if (e.shiftKey) selectRange(p);
        else selectSingle(p);
      }
      function onGridAreaClick(e) {
        state.contextMenu.open = false;
        if (e.target === e.currentTarget) state.selection = [];
      }
      function selectAll() { state.selection = [...navOrder.value]; }

      // ---------- tags ----------
      // Changes run in order, each seeing the tags the last one left, however
      // long the files take to read. `choose` gets the selection as [path, file]
      // pairs and returns { paths, action, name } for main's 'tag-files'.
      let tagWork = Promise.resolve();
      function queueTagWork(fn) {
        tagWork = tagWork.then(fn).catch((e) => toast(e.message, 'error'));
        return tagWork;
      }
      function changeTags(choose) {
        const selected = [...state.selection];
        return queueTagWork(async () => {
          const { paths, action, name } = choose(selected.map((p) => [p, state.files.get(p)]).filter(([, f]) => f));
          if (!paths.length) return;
          if (action === 'set' && paths.length > 50) toast(`Tagging ${paths.length} files…`, 'notice');
          const files = new Map(paths.map((p) => [p, state.files.get(p)]));
          const { done, failed } = await window.retriever.tagFiles(paths, action, name);
          flushFsEvents(); // events sent before this reply must not undo it
          for (const { filePath: p, tags } of done) {
            const f = state.files.get(p) || files.get(p);
            state.undoStack.push({ type: 'tags', path: p, prevTags: [...f.tags] });
            f.tags = tags;
            if (tags.length) persistedTags[p] = [...tags]; else delete persistedTags[p];
          }
          if (failed.length) toast(`Couldn’t tag ${failed.length} file${failed.length === 1 ? '' : 's'}: ${failed[0].error}`, 'error');
        });
      }
      const pathsOf = (files) => files.map(([p]) => p);
      function applyTagToSelection(name) {
        return changeTags((files) => ({ paths: pathsOf(files), action: 'set', name }));
      }
      // Keyboard toggle: if every selected file already has the tag, remove it
      // from all of them; otherwise add it to the ones missing it.
      function toggleTagOnSelection(name) {
        return changeTags((files) => {
          const untagged = files.filter(([, f]) => !f.tags.includes(name));
          return untagged.length
            ? { paths: pathsOf(untagged), action: 'set', name }
            : { paths: pathsOf(files), action: 'remove', name };
        });
      }
      function clearTagsForSelection() {
        return changeTags((files) => ({ paths: pathsOf(files), action: 'clear' }));
      }
      function pickFromTagMenu(name) {
        state.tagMenu.open = false;
        if (name) applyTagToSelection(name); else clearTagsForSelection();
      }

      // ---------- rotation ----------
      function rotateSelection(delta) {
        for (const p of state.selection) {
          const prev = state.rotations[p] || 0;
          state.rotations[p] = (prev + delta + 360) % 360;
          state.undoStack.push({ type: 'rotate', path: p, prevDeg: prev });
        }
      }

      // Writes the pending (session-only) rotations of the selection into the
      // files themselves — lossless, see main/rotate-worker.js. Fresh
      // thumbnails/previews are loaded *before* the CSS rotation is cleared so
      // the tile never flashes through a double-rotated state.
      // One save at a time: until it finishes the rotations still look pending,
      // and saving them again would rotate the files twice.
      let savingRotations = false;
      const savingPaths = new Set();
      async function saveRotationsToDisk() {
        if (savingRotations) { toast('Still saving the last rotation…', 'notice'); return; }
        const items = [...state.selection]
          .filter((p) => state.rotations[p])
          .map((p) => ({ filePath: p, degrees: state.rotations[p] }));
        if (!items.length) { toast('No pending rotations to save — rotate with [ ] first.', 'notice'); return; }
        savingRotations = true;
        for (const i of items) savingPaths.add(i.filePath);
        try {
          await writeRotations(items);
        } catch (e) {
          toast(e.message, 'error');
        } finally {
          savingRotations = false;
          savingPaths.clear();
        }
      }
      async function writeRotations(items) {
        const degrees = new Map(items.map((i) => [i.filePath, i.degrees]));
        const results = await window.retriever.rotateFiles(items);
        for (const r of results) if (r.ok) rotatedMtimes.set(r.filePath, r.mtimeMs);
        const rotated = results.filter((x) => x.ok).map((x) => x.filePath);
        await eachLimit(rotated, 8, async (p) => {
          const rev = (state.fileRev[p] || 0) + 1;
          let thumbUrl = '', preview;
          try {
            const thumb = await window.retriever.getThumbnail(p);
            if (thumb) { thumbUrl = fileUrl(thumb) + '?r=' + rev; await preloadImage(thumbUrl); }
            // Only a picture on screen in the viewer needs its large version now.
            if (state.viewMode === 'viewer' && (p === activePath.value || state.comparePaths.includes(p))) {
              if (isTiffPath(p)) preview = await window.retriever.getImagePreview(p);
              else await preloadImage(fileUrl(p) + '?r=' + rev);
            }
          } catch { /* shown again from disk on demand */ }
          state.fileRev[p] = rev;
          state.gridThumbs.set(p, thumbUrl);
          dropPreview(p);
          if (preview) setPreview(p, preview);
          const f = state.files.get(p);
          if (f) { f.dims = null; f.info = null; }
          // Whatever was turned further while saving stays pending.
          state.rotations[p] = ((state.rotations[p] || 0) - degrees.get(p) + 360) % 360;
        });
        // Rotation undo entries for these files no longer describe anything.
        const saved = new Set(rotated);
        state.undoStack = state.undoStack.filter((a) => !(a.type === 'rotate' && saved.has(a.path)));
        const failed = results.filter((x) => !x.ok);
        const done = results.length - failed.length;
        const tagged = results.filter((x) => x.ok && x.method === 'tag').length;
        let msg = done ? `Saved rotation to ${done} file${done === 1 ? '' : 's'}` : '';
        if (tagged) msg += ` (${tagged} via EXIF orientation tag — pixels untouched)`;
        if (failed.length) msg += `${msg ? ' · ' : ''}${failed.length} failed: ${failed[0].error}`;
        toast(msg, failed.length ? 'error' : 'success');
      }

      // ---------- grouping ----------
      async function groupSelection() {
        if (state.selection.length < 2) { toast('Select two or more files to group them.', 'notice'); return; }
        // A selection that touches a group extends it: a file is never put in a second one.
        const gid = state.selection.map((p) => groupMembership.value.get(p)).find(Boolean);
        if (gid) {
          if (!addSelectionToGroup(gid)) toast('Those files are already grouped together.', 'notice');
          return;
        }
        const members = [...state.selection];
        const key = members[0];
        const name = stripExt(key) + '_seq';
        if (members.length > 50) toast(`Grouping ${members.length} files…`, 'notice');
        try {
          const id = await window.retriever.createGroup(name, members);
          state.groups.push({ id, name, memberPaths: members, keyPath: key });
        } catch (e) { toast(e.message, 'error'); }
      }
      function ungroup(gid) {
        const i = state.groups.findIndex((g) => g.id === gid);
        if (i !== -1) state.groups.splice(i, 1);
        forgetExpansion(gid);
        window.retriever.deleteGroup(gid).catch((e) => toast(e.message, 'error'));
      }
      function toggleExpand(gid) {
        state.expandedGroups.has(gid) ? state.expandedGroups.delete(gid) : state.expandedGroups.add(gid);
        saveSession();
      }
      // Applies to the groups shown in the grid; ones already in that state stay put.
      function setAllGroupsExpanded(expanded) {
        for (const e of gridEntries.value) {
          if (e.type !== 'group') continue;
          if (expanded) state.expandedGroups.add(e.group.id); else state.expandedGroups.delete(e.group.id);
        }
        saveSession();
      }
      // Adds the selection to a group, merging in whole any other group it touches.
      // Returns false when the group already holds everything selected.
      function addSelectionToGroup(gid) {
        const g = groupById.value.get(gid);
        if (!g) return false;
        const mergeIds = [...new Set(state.selection.map((p) => groupMembership.value.get(p)))]
          .filter((id) => id && id !== gid);
        const members = new Set(g.memberPaths);
        const added = [...new Set([...mergeIds.flatMap((id) => groupById.value.get(id).memberPaths), ...state.selection])]
          .filter((p) => !members.has(p));
        if (!added.length && !mergeIds.length) return false;
        g.memberPaths.push(...added);
        state.groups = state.groups.filter((x) => !mergeIds.includes(x.id));
        mergeIds.forEach(forgetExpansion);
        // Files now inside a collapsed group have no tile of their own to stay selected.
        if (!state.expandedGroups.has(gid)) selectSingle(groupCover(g));
        window.retriever.addToGroup(gid, added, mergeIds).catch((e) => { toast(e.message, 'error'); reloadGroups(); });
        return true;
      }

      function removeSelectionFromGroup(gid) {
        const g = groupById.value.get(gid);
        if (!g) return;
        const removed = g.memberPaths.filter((p) => selectionSet.value.has(p));
        if (!removed.length) return;
        const remaining = g.memberPaths.filter((p) => !selectionSet.value.has(p));
        if (remaining.length < 2) { ungroup(gid); return; }
        g.memberPaths = remaining;
        if (!remaining.includes(g.keyPath)) g.keyPath = remaining[0];
        window.retriever.removeFromGroup(gid, removed).catch((e) => toast(e.message, 'error'));
      }
      // Which dynamic action the expanded group's toolbar offers for the current
      // selection: 'add' (only outside files), 'remove' (only members), or null.
      function groupSelectionAction(gid) {
        const g = groupById.value.get(gid);
        if (!g || !state.selection.length) return null;
        const inside = g.memberPaths.filter((p) => selectionSet.value.has(p)).length;
        if (inside === 0) return 'add';
        return inside === state.selection.length ? 'remove' : null;
      }

      // ---------- file ops ----------
      async function duplicateFiles(paths) {
        for (const p of paths) {
          try { await window.retriever.duplicateFile(p); } catch (e) { toast(e.message, 'error'); }
        }
      }
      async function openInExternalEditor(paths) {
        try { await window.retriever.openInExternalEditor(paths); } catch (e) { toast(e.message, 'error'); }
      }
      // A selected collapsed group stands in for all its members; an expanded
      // one only contributes the members actually selected.
      // Compare view acts on the pictures shown, never on the rest of their group.
      function expandGroups(paths) {
        if (compareMode.value) return [...paths];
        return [...new Set(paths.flatMap((p) => {
          const g = groupByKey.value.get(p);
          return g && !state.expandedGroups.has(g.id) ? [...g.memberPaths] : [p];
        }))];
      }
      function openSelectionInEditor() {
        const paths = expandGroups(state.selection).filter((p) => state.files.has(p));
        if (!paths.length) return;
        if (paths.length <= EDITOR_CONFIRM_ABOVE) { openInExternalEditor(paths); return; }
        state.openEditorDialog.paths = paths;
        state.openEditorDialog.open = true;
      }
      function commitOpenInEditor() {
        state.openEditorDialog.open = false;
        openInExternalEditor([...state.openEditorDialog.paths]); // plain array for IPC
      }
      async function stripMetadataForSelection(options) {
        const paths = [...state.selection]; // plain array — see moveOrCopySelection for why
        state.cleanupDialogOpen = false;
        if (!paths.length) return;
        try {
          const results = await window.retriever.stripMetadata(paths, options);
          const skipped = results.filter((r) => r.skipped).length;
          const done = results.length - skipped;
          let msg = `Stripped metadata from ${done} file${done === 1 ? '' : 's'}`;
          if (skipped) msg += ` · ${skipped} unsupported format${skipped === 1 ? '' : 's'} skipped`;
          toast(msg);
        } catch (e) { toast(e.message, 'error'); }
      }
      async function moveOrCopySelection(mode) {
        // Spread to a plain array — state.selection is a Vue reactive Proxy,
        // and Electron's IPC structured-clone can't serialize that directly.
        const paths = expandGroups(state.selection.length ? state.selection : (state.contextMenu.targetPath ? [state.contextMenu.targetPath] : []));
        if (!paths.length) return;
        const destDir = await window.retriever.chooseDestinationFolder();
        if (!destDir) return;
        return transferFilesTo(mode, paths, destDir);
      }
      // ---------- drag tiles onto a tree folder ----------
      // Dragging an unselected tile drags just that tile; dragging a selected
      // one drags the whole selection. Collapsed group tiles stand in for all members.
      function onTileDragStart(e, p) {
        const wasSelected = selectionSet.value.has(p);
        if (!wasSelected) selectSingle(p);
        const paths = expandGroups(state.selection);
        e.dataTransfer.setData('application/x-retriever-files', JSON.stringify(paths));
        e.dataTransfer.effectAllowed = 'move';
        setStackDragImage(e, paths.length, wasSelected);
      }
      // A small stack under the cursor, so the drop target stays visible. Drawn
      // from thumbnails already on screen: dragstart can't wait for a load.
      function setStackDragImage(e, count, wasSelected) {
        const tile = e.currentTarget;
        const imgsIn = (el) => [...el.querySelectorAll('.tile-thumb > img, .front img')];
        // An unselected tile drags alone; the DOM still marks the old selection.
        const others = wasSelected ? [...document.querySelectorAll('.tile.selected')].filter((t) => t !== tile) : [];
        const imgs = [tile, ...others].flatMap(imgsIn).filter((img) => img.complete && img.naturalWidth).slice(0, Math.min(count, 3));
        if (!imgs.length) return;

        const size = Math.round(tile.clientWidth / 3);
        const step = 5;
        const side = size + step * (imgs.length - 1);
        const canvas = document.createElement('canvas');
        const dpr = window.devicePixelRatio || 1;
        canvas.width = canvas.height = Math.round(side * dpr);
        canvas.style.cssText = `position:fixed;left:-9999px;top:0;width:${side}px;height:${side}px`;
        const ctx = canvas.getContext('2d');
        ctx.scale(dpr, dpr);

        // Back to front, so the dragged tile ends up on top.
        for (let i = imgs.length - 1; i >= 0; i--) {
          const img = imgs[i];
          const m = new DOMMatrix(getComputedStyle(img).transform);
          const angle = Math.atan2(m.b, m.a);
          const sideways = Math.abs(Math.sin(angle)) > 0.5;
          const scale = size / Math.max(img.naturalWidth, img.naturalHeight);
          const w = img.naturalWidth * scale, h = img.naturalHeight * scale;
          ctx.save();
          ctx.translate(size / 2 + step * i, size / 2 + step * i);
          ctx.rotate(angle);
          ctx.drawImage(img, -w / 2, -h / 2, w, h);
          ctx.strokeStyle = 'rgba(255, 255, 255, .7)';
          ctx.strokeRect(-w / 2 + .5, -h / 2 + .5, w - 1, h - 1);
          ctx.restore();
          // How big the top card looks, for placing the count on it.
          if (i === 0 && count > 1) drawDragCount(ctx, count, (size + (sideways ? h : w)) / 2, (size - (sideways ? w : h)) / 2);
        }

        document.body.appendChild(canvas);
        e.dataTransfer.setDragImage(canvas, 0, 0);
        // The snapshot is taken after this handler returns.
        setTimeout(() => canvas.remove(), 0);
      }
      function drawDragCount(ctx, count, right, top) {
        const label = String(count);
        ctx.font = '600 11px sans-serif';
        const width = Math.max(18, ctx.measureText(label).width + 10);
        ctx.fillStyle = 'rgba(0, 0, 0, .8)';
        ctx.beginPath();
        ctx.roundRect(right - width - 2, top + 2, width, 18, 9);
        ctx.fill();
        ctx.fillStyle = '#fff';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(label, right - 2 - width / 2, top + 11);
      }
      // Group tiles are selected by their key file but stand in for every member.
      // Resolves with { action, applyAll }, or null if the user cancels.
      let conflictResolve = null;
      function askConflict(name, destName, remaining, mode) {
        Object.assign(state.conflictPrompt, { open: true, name, destName, remaining, mode });
        return new Promise((resolve) => { conflictResolve = resolve; });
      }
      function answerConflict(action, applyAll) {
        state.conflictPrompt.open = false;
        if (conflictResolve) conflictResolve(action ? { action, applyAll } : null);
        conflictResolve = null;
      }
      // The one move/copy path — context menu, ⌘⌥M/⌘⌥C and drag-to-folder all land here.
      // Collisions are all resolved up front so cancelling leaves everything untouched.
      async function transferFilesTo(mode, paths, destDir) {
        const destName = basename(destDir) || destDir;
        try {
          const conflicts = await window.retriever.findTransferConflicts(paths, destDir);
          const resolutions = {};
          for (let i = 0; i < conflicts.length; i++) {
            const choice = await askConflict(basename(conflicts[i]), destName, conflicts.length - i - 1, mode);
            if (!choice) return;
            for (const c of choice.applyAll ? conflicts.slice(i) : [conflicts[i]]) resolutions[c] = choice.action;
            if (choice.applyAll) break;
          }
          const r = await window.retriever[mode === 'move' ? 'moveFiles' : 'copyFiles'](paths, destDir, resolutions);
          const moved = r.done.length;
          if (mode === 'move' && moved) {
            state.selection = [];
            // Don't wait on the watcher: it can miss events, and we know
            // where these went.
            flushFsEvents();
            for (const p of r.sources) {
              noteDeparture(p);
              state.files.delete(p);
              dropFromCompare(p);
            }
            await reloadGroups();
          }
          const verb = mode === 'move' ? 'moved' : 'copied';
          const notes = [];
          if (r.replaced) notes.push(`${r.replaced} replaced`);
          if (r.renamed) notes.push(`${r.renamed} kept both`);
          if (r.skipped) notes.push(`${r.skipped} skipped`);
          const suffix = notes.length ? ` (${notes.join(', ')})` : '';
          if (r.failed.length) {
            toast(`${moved}/${moved + r.failed.length} ${verb}, ${r.failed.length} failed${suffix}: ${r.failed[0].error}`, 'error');
          } else if (moved) {
            toast(`${mode === 'move' ? 'Moved' : 'Copied'} ${moved} file${moved === 1 ? '' : 's'} to ${destName}${suffix}`);
          } else if (r.skipped) {
            toast(`Nothing ${verb}${suffix}`, 'notice');
          }
        } catch (e) { toast(e.message, 'error'); }
      }
      // An untagged file's rename reaches us as removed+added (no `moved`),
      // which would strand the selection on the dead old path and leave the
      // active view (viewer, info strip) with no file to show. Remember the
      // expected new path so the `removed` handler can carry the selection over.
      async function renameTracked(p, newName) {
        const newPath = dirname(p) + '/' + newName;
        if (newPath === p) return p;
        pendingRenames.set(p, newPath);
        try {
          return await window.retriever.renameFile(p, newName);
        } catch (e) {
          pendingRenames.delete(p);
          throw e;
        }
      }
      function startInlineRename(p) {
        // The viewer has no tile to edit in place, so use a dialog there.
        if (state.viewMode === 'viewer') { state.fileRenameDialog.path = p; state.fileRenameDialog.open = true; return; }
        // A collapsed group has no filename to edit, so open it first.
        const gid = groupMembership.value.get(p);
        if (gid && !state.expandedGroups.has(gid)) toggleExpand(gid);
        state.inlineRenamePath = p;
        state.inlineRenameValue = stripExt(p);
      }
      async function commitInlineRename() {
        const p = state.inlineRenamePath;
        if (!p) return;
        const f = state.files.get(p);
        const ext = extname(p) ? '.' + extname(p) : '';
        const newBase = state.inlineRenameValue.trim();
        const newName = newBase + ext;
        state.inlineRenamePath = null;
        // Empty base name is a no-op (`newName` would otherwise be just ".ext").
        if (!f || !newBase || newName === f.name) return;
        try {
          await renameTracked(p, newName);
        } catch (e) {
          toast(e.message, 'error');
        }
      }
      function cancelInlineRename() { state.inlineRenamePath = null; }
      async function commitFileRename(newBase) {
        const p = state.fileRenameDialog.path;
        state.fileRenameDialog.open = false;
        const f = state.files.get(p);
        const ext = extname(p) ? '.' + extname(p) : '';
        const newName = newBase.trim() + ext;
        if (!f || !newBase.trim() || newName === f.name) return;
        try { await renameTracked(p, newName); } catch (e) { toast(e.message, 'error'); }
      }

      // Defined as a real function rather than inline in the template: an
      // expression embedded directly in a `@rename="..."` attribute is
      // compiled inside Vue's `with(_ctx)` block, where a bare `window`
      // reference resolves through the component's render-context proxy
      // instead of the real global — it silently evaluates to undefined
      // there, breaking `window.retriever.*`.
      async function commitMassRename(previews) {
        for (const p of previews) {
          try { await renameTracked(p.file.path, p.next); } catch (e) { toast(e.message, 'error'); }
        }
        state.renameDialogOpen = false;
      }

      async function revealInFinder(p) { await window.retriever.revealInFinder(p); }
      function openPrivacySettings() { window.retriever.openPrivacySettings(); }

      // ---------- context menu ----------
      function openFileContextMenu(e, p) {
        e.preventDefault();
        // In compare view every tile is selected; the menu acts on this one only.
        if (compareMode.value || !state.selection.includes(p)) selectSingle(p);
        state.contextMenu.open = true;
        state.contextMenu.x = Math.min(e.clientX, window.innerWidth - 236);
        state.contextMenu.y = Math.min(e.clientY, window.innerHeight - 400);
        state.contextMenu.targetPath = p;
      }
      function handleContextAction(action) {
        const p = state.contextMenu.targetPath;
        state.contextMenu.open = false;
        switch (action) {
          case 'open-editor': openSelectionInEditor(); break;
          case 'rename': startInlineRename(p); break;
          case 'duplicate': duplicateFiles(state.selection.length ? state.selection : [p]); break;
          case 'move': moveOrCopySelection('move'); break;
          case 'copy': moveOrCopySelection('copy'); break;
          case 'tag': state.tagMenu.open = true; state.tagMenu.x = state.contextMenu.x + 10; state.tagMenu.y = state.contextMenu.y + 10; break;
          case 'edit-note': editNote(p); break;
          case 'clear-note': Object.assign(state.noteClearDialog, { open: true, path: p }); break;
          case 'group': groupSelection(); break;
          case 'rotate': rotateSelection(90); break;
          case 'save-rotation': saveRotationsToDisk(); break;
          case 'strip-metadata': state.cleanupDialogOpen = true; break;
          case 'reveal': revealInFinder(p); break;
          case 'delete': confirmFileDelete(state.selection.length ? state.selection : [p]); break;
        }
      }
      function confirmFileDelete(paths) {
        if (!paths.length) return;
        state.fileDeleteDialog.paths = paths;
        state.fileDeleteDialog.open = true;
      }
      async function commitFileDelete() {
        const paths = state.fileDeleteDialog.paths;
        state.fileDeleteDialog.open = false;
        if (!paths.length) return;
        const trashed = [];
        for (const p of paths) {
          try {
            await window.retriever.trashPath(p);
            trashed.push(p);
          } catch (e) { toast(e.message, 'error'); }
        }
        flushFsEvents();
        for (const p of trashed) {
          noteDeparture(p);
          state.files.delete(p);
          dropFromCompare(p);
        }
        toast(`Moved ${paths.length} file${paths.length === 1 ? '' : 's'} to Trash`);
        const deleted = new Set(paths);
        const viewingDeleted = state.viewMode === 'viewer' && deleted.has(activePath.value);
        state.selection = state.selection.filter((p) => !deleted.has(p));
        if (viewingDeleted) backToGrid();
      }

      // ---------- tree folder context menu ----------
      function openFolderContextMenu(e, p) {
        e.preventDefault();
        state.folderContextMenu.open = true;
        state.folderContextMenu.x = Math.min(e.clientX, window.innerWidth - 202);
        state.folderContextMenu.y = Math.min(e.clientY, window.innerHeight - 120);
        state.folderContextMenu.targetPath = p;
      }
      async function openFolderInNewTab(dir) {
        addTab();
        await beginWatch(dir);
      }
      function handleFolderContextAction(action) {
        const p = state.folderContextMenu.targetPath;
        const isRoot = p === activeTab.value.rootDir;
        state.folderContextMenu.open = false;
        switch (action) {
          case 'open-new-tab': openFolderInNewTab(p); break;
          case 'rename':
            if (isRoot) return;
            state.folderRenameDialog.path = p;
            state.folderRenameDialog.open = true;
            break;
          case 'delete':
            if (isRoot) return;
            state.folderDeleteDialog.path = p;
            state.folderDeleteDialog.open = true;
            break;
        }
      }
      async function commitFolderRename(newName) {
        const p = state.folderRenameDialog.path;
        state.folderRenameDialog.open = false;
        const trimmed = (newName || '').trim();
        if (!p || !trimmed || trimmed === basename(p)) return;
        try {
          const renamed = await window.retriever.renameFile(p, trimmed);
          // A folder without photos reports nothing when only its case changes.
          if (renamed.toLowerCase() === p.toLowerCase()) {
            recaseFolders((dir) => (dir === p || dir.startsWith(p + '/') ? renamed + dir.slice(p.length) : dir));
            scheduleResync();
          }
          toast(`Renamed to "${trimmed}"`);
        } catch (e) { toast(e.message, 'error'); }
      }
      async function commitFolderDelete() {
        const p = state.folderDeleteDialog.path;
        state.folderDeleteDialog.open = false;
        if (!p) return;
        try {
          await window.retriever.trashPath(p);
          toast(`Moved "${basename(p)}" to Trash`);
          if (state.folderFilter === p || state.folderFilter.startsWith(p + '/')) selectFolder(activeTab.value.rootDir);
        } catch (e) { toast(e.message, 'error'); }
      }

      // ---------- viewer ----------
      function openViewer(p) { selectSingle(p); state.viewMode = 'viewer'; state.comparePaths.length = 0; }
      function backToGrid() { restoreGridScroll = true; state.viewMode = 'grid'; state.comparePaths.length = 0; }
      function stepViewer(delta) {
        const order = navOrder.value;
        const i = order.indexOf(activePath.value);
        if (i === -1) return;
        const next = order[(i + delta + order.length) % order.length];
        if (next) { selectSingle(next); state.comparePaths.length = 0; }
      }
      const compareMode = computed(() => state.viewMode === 'viewer' && state.comparePaths.length > 1);
      const comparableSelectionCount = computed(() => state.selection.filter(isImagePath).length);
      const compareGridDims = computed(() => {
        const n = state.comparePaths.length;
        if (n <= 3) return { cols: n, rows: 1 };
        return { cols: Math.ceil(n / 2), rows: 2 };
      });
      function openCompareView() {
        const paths = state.selection.filter(isImagePath);
        if (paths.length < 2) { toast('Select 2–6 image files to compare.', 'notice'); return; }
        if (paths.length > 6) toast('Compare shows up to 6 images at once — showing the first 6.', 'notice');
        state.comparePaths = paths.slice(0, 6);
        state.viewMode = 'viewer';
      }
      function exitCompareToSingle(p) { state.comparePaths.length = 0; selectSingle(p); }
      // A file that was trashed, moved or removed leaves the comparison; with
      // one picture left, show that one on its own.
      function dropFromCompare(p) {
        const i = state.comparePaths.indexOf(p);
        if (i === -1) return;
        state.comparePaths.splice(i, 1);
        state.selection = state.selection.filter((x) => x !== p);
        if (state.comparePaths.length === 1) exitCompareToSingle(state.comparePaths[0]);
      }
      function renameInCompare(from, to) {
        const i = state.comparePaths.indexOf(from);
        if (i !== -1) state.comparePaths[i] = to;
      }

      // ---------- contact sheet ----------
      // A peer view of Browse (not a dialog) that replaces the grid in the
      // same tab and lays the current folder's files onto printable pages.
      // Settings live on the tab object itself (tab.sheet) so they're
      // remembered per tab, per the design doc, without a separate store.
      const PAGE_SIZES_IN = { letter: { w: 8.5, h: 11 }, a4: { w: 8.27, h: 11.69 } };
      function sheetPageDims(sheet) {
        const base = sheet.pageSize === 'custom' ? { w: sheet.customW, h: sheet.customH } : PAGE_SIZES_IN[sheet.pageSize];
        return sheet.orientation === 'landscape' ? { w: base.h, h: base.w } : { w: base.w, h: base.h };
      }
      // The thumbnail-size slider is the only layout control (per the design
      // doc): it sets a target cell size in inches, and columns/rows are
      // whatever fit that cell into the page box, with spacing distributed
      // by the gap term below rather than tracked separately.
      function sheetGridDims(sheet) {
        const { w, h } = sheetPageDims(sheet);
        const margin = 0.4, gap = 0.08;
        const usableW = Math.max(0.5, w - margin * 2);
        const usableH = Math.max(0.5, h - margin * 2);
        const cellW = 0.75 + ((sheet.thumbSize - 60) / 160) * 1.5;
        const cellH = cellW * (sheet.captionOn ? 1.25 : 1);
        const cols = Math.max(1, Math.round((usableW + gap) / (cellW + gap)));
        const rows = Math.max(1, Math.round((usableH + gap) / (cellH + gap)));
        return { cols, rows, cellW, cellH };
      }
      const sheetSourceFiles = computed(() => {
        const sheet = activeTab.value.sheet;
        if (!state.folderFilter) return [];
        let list = allFiles.value.filter((f) => f.dir === state.folderFilter ||
          (sheet.includeSubfolders && f.dir.startsWith(state.folderFilter + '/')));
        if (sheet.onlyTaggedSelect) list = list.filter((f) => f.tags.includes('select'));
        return list;
      });
      const sheetGrid = computed(() => sheetGridDims(activeTab.value.sheet));
      const sheetDims = computed(() => sheetPageDims(activeTab.value.sheet));
      const sheetPerPage = computed(() => sheetGrid.value.cols * sheetGrid.value.rows);
      const sheetPages = computed(() => {
        const per = sheetPerPage.value;
        const sel = activeTab.value.sheet.selected.filter((p) => state.files.has(p));
        const pages = [];
        for (let i = 0; i < sel.length; i += per) pages.push(sel.slice(i, i + per));
        return pages.length ? pages : [[]];
      });
      const sheetFilenameStem = computed(() => {
        const sheet = activeTab.value.sheet;
        if (sheet.filenameStem) return sheet.filenameStem;
        const folderName = basename(state.folderFilter || activeTab.value.rootDir || 'sheet');
        return folderName.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '') + '_sheet';
      });
      const sheetCurrentPageFiles = computed(() => {
        const sheet = activeTab.value.sheet;
        const page = sheetPages.value[Math.min(sheet.page, sheetPages.value.length) - 1] || [];
        return page.map((p) => state.files.get(p)).filter(Boolean);
      });
      const sheetSelectedSet = computed(() => new Set(activeTab.value.sheet.selected));

      // The source strip only mounts the cells around its scroll position, like
      // the grid. SF_STRIDE is .sf-cell's width plus .sf-track's gap.
      const SF_STRIDE = 104, SF_OVERSCAN = 5;
      const sfScrollLeft = ref(0);
      const windowWidth = ref(window.innerWidth); // the strip spans the window
      window.addEventListener('resize', () => { windowWidth.value = window.innerWidth; });
      function onSheetStripScroll(e) { sfScrollLeft.value = e.target.scrollLeft; }
      const sheetStrip = computed(() => {
        const files = sheetSourceFiles.value;
        const shown = Math.ceil(windowWidth.value / SF_STRIDE) + 2 * SF_OVERSCAN;
        const first = Math.floor(sfScrollLeft.value / SF_STRIDE) - SF_OVERSCAN;
        const start = Math.max(0, Math.min(first, files.length - shown));
        return {
          files: files.slice(start, start + shown),
          style: { width: `${files.length * SF_STRIDE}px`, paddingLeft: `${start * SF_STRIDE}px` },
        };
      });
      function switchToSheet() {
        if (!activeTab.value.rootDir) return;
        if (state.viewMode !== 'sheet') sfScrollLeft.value = 0; // the strip is about to mount
        state.viewMode = 'sheet';
        state.comparePaths.length = 0;
        const sheet = activeTab.value.sheet;
        if (!sheet.selected.length) sheet.selected = sheetSourceFiles.value.map((f) => f.path);
      }
      function switchToBrowse() { restoreGridScroll = true; state.viewMode = 'grid'; }
      function toggleSheetView() { state.viewMode === 'sheet' ? switchToBrowse() : switchToSheet(); }
      function toggleSheetSelect(e, p) {
        const sheet = activeTab.value.sheet;
        const i = sheet.selected.indexOf(p);
        if (e && e.shiftKey && sheet.selected.length) {
          const order = sheetSourceFiles.value.map((f) => f.path);
          const last = sheet.selected[sheet.selected.length - 1];
          const a = order.indexOf(last), b = order.indexOf(p);
          if (a !== -1 && b !== -1) {
            const [lo, hi] = a < b ? [a, b] : [b, a];
            sheet.selected = [...new Set([...sheet.selected, ...order.slice(lo, hi + 1)])];
            return;
          }
        }
        if (i === -1) sheet.selected.push(p); else sheet.selected.splice(i, 1);
      }
      function selectAllSheetSource() { activeTab.value.sheet.selected = sheetSourceFiles.value.map((f) => f.path); }
      function clearSheetSelection() { activeTab.value.sheet.selected = []; }
      function resetSheetLayout() {
        const sheet = activeTab.value.sheet;
        const selected = sheet.selected;
        activeTab.value.sheet = Object.assign(defaultSheet(), { selected });
      }
      function sheetStepPage(delta) {
        const sheet = activeTab.value.sheet;
        sheet.page = Math.min(Math.max(1, sheet.page + delta), sheetPages.value.length);
      }
      async function exportContactSheet() {
        const sheet = activeTab.value.sheet;
        if (!sheet.selected.length) { toast('Select at least one image for the sheet.', 'notice'); return; }
        const { w, h } = sheetPageDims(sheet);
        const grid = sheetGrid.value;
        const pages = sheetPages.value.map((pg) => pg.map((p) => ({ path: p })));
        const destDir = state.folderFilter || activeTab.value.rootDir;
        Object.assign(state.sheetExport, { active: true, stage: 'images', loaded: 0, total: 0 });
        try {
          const result = await window.retriever.exportContactSheet({
            pages, pageWidthIn: w, pageHeightIn: h, bg: sheet.bg, cols: grid.cols, rows: grid.rows,
            caption: { on: sheet.captionOn, size: sheet.captionSize, color: sheet.captionColor },
            destDir, filenameStem: sheetFilenameStem.value,
          });
          if (result.canceled) return;
          toast(`Exported ${result.pages} page${result.pages === 1 ? '' : 's'} to ${shortenPath(result.path)}`);
        } catch (e) { toast(e.message, 'error'); } finally {
          state.sheetExport.active = false;
        }
      }
      const sheetExportLabel = computed(() => {
        const ex = state.sheetExport;
        if (ex.stage === 'images') return ex.total ? `Preparing thumbnails… ${ex.loaded}/${ex.total}` : 'Preparing thumbnails…';
        if (ex.stage === 'rendering') return 'Rendering PDF…';
        if (ex.stage === 'writing') return 'Writing file…';
        return 'Exporting…';
      });
      const sheetExportPct = computed(() => {
        const ex = state.sheetExport;
        if (ex.stage === 'images') return ex.total ? Math.round((ex.loaded / ex.total) * 80) : 0;
        if (ex.stage === 'rendering') return 90;
        if (ex.stage === 'writing') return 97;
        return 0;
      });

      // ---------- file info (lazy) ----------
      // Fetches what the info strip shows about the active file, again whenever
      // the file changed (which clears info and dims).
      watch(() => {
        const f = activeFile.value;
        return f && (!f.info || !f.dims) ? `${f.path}:${f.mtimeMs}` : null;
      }, async (key) => {
        if (!key) return;
        const f = activeFile.value;
        const { path: p, mtimeMs } = f;
        const [info, [dims]] = await Promise.all([window.retriever.getFileInfo(p), window.retriever.getDimensions([p])]);
        if (f.path !== p || f.mtimeMs !== mtimeMs) return; // outdated
        if (!f.info) f.info = info || {};
        if (!f.dims && dims) f.dims = dims;
      });
      // Fallback for a header that couldn't be read. A TIFF's preview is scaled
      // down, so its size would be wrong.
      function onImageLoad(f, e) {
        if (f && !f.dims && !isTiffPath(f.path)) f.dims = { w: e.target.naturalWidth, h: e.target.naturalHeight };
      }

      // ---------- tabs ----------
      // Only one folder can actually be watched at a time (see startWatching
      // in main/index.js — a single chokidar instance, not one per root), so
      // switching tabs re-points that single watcher at the target tab's
      // rootDir rather than keeping N watchers live. This is also what
      // makes a tab's location survive a switch: previously nothing
      // re-attached the watcher, so an inactive tab just showed an empty,
      // non-watching grid until re-navigated.
      async function activateTab(tab) {
        const watching = startWatch(tab.rootDir);
        state.files.clear();
        state.groups = [];
        state.expandedGroups.clear();
        for (const id of (tab.expandedGroups || [])) state.expandedGroups.add(id);
        state.selection = [];
        state.expandedFolders.clear();
        for (const p of (tab.expandedFolders || [])) state.expandedFolders.add(p);
        state.subfoldersCache.clear();
        state.viewMode = 'grid';
        state.permissionDenied.active = false;
        state.indexing.active = true;
        state.indexing.seen = 0;
        state.hasIndexedOnce = false;
        for (const t of state.tabs) t.watching = false;
        tab.watching = true;

        // Paint from the last-known listing immediately instead of sitting on
        // an empty grid until chokidar's rescan (kicked off below) completes
        // — see snapshotCurrentTab/seededPaths above.
        const snapshot = tabSnapshots.get(tab.rootDir);
        if (snapshot && snapshot.length) {
          seededPaths = new Set();
          confirmedPaths = new Set();
          for (const s of snapshot) {
            seededPaths.add(s.path);
            state.files.set(s.path, {
              path: s.path, name: basename(s.path), dir: dirname(s.path),
              tags: [], addedAt: 0,
              info: null, dims: null, size: s.size, mtimeMs: s.mtimeMs,
            });
          }
          state.indexing.active = false;
          state.hasIndexedOnce = true;
          hydrateNotes();
        } else {
          seededPaths = null;
          confirmedPaths = null;
        }

        // Before the await: it acts on the active tab, which may change by then.
        selectFolder(tab.folderFilter || tab.rootDir);
        await watching;
        hydrateTags();
        hydrateGroups();
      }
      // Force a fresh scan of the active tab's root: keeps the grid seeded from the
      // last listing (stale entries drop on 'ready'), restarts the watcher — which
      // re-lists every file, re-hashes files matching lost rows to re-attach
      // moved/renamed tags, and marks tracked rows whose file is gone as lost in the catalog.
      async function refreshFolder() {
        const tab = activeTab.value;
        if (!tab || !tab.rootDir) return;
        tab.folderFilter = state.folderFilter;
        snapshotCurrentTab(tab); // activateTab restores expansion from the tab
        state.gridThumbs.clear();
        toast('Rescanning folder…', 'notice');
        await activateTab(tab);
      }
      async function selectTab(id) {
        if (id === state.activeTabId) return;
        const tab = state.tabs.find((t) => t.id === id);
        if (!tab) return;
        snapshotCurrentTab();
        state.activeTabId = id;
        if (tab.rootDir) await activateTab(tab);
        saveSession();
      }
      function addTab() {
        snapshotCurrentTab();
        const t = { id: uid('tab'), rootDir: null, watching: false, label: 'Untitled', folderFilter: null, expandedFolders: null, expandedGroups: null, sheet: defaultSheet() };
        state.tabs.push(t);
        state.activeTabId = t.id;
        saveSession();
      }
      // Tabs reorder live as one is dragged along the strip. The private drag type
      // keeps tabs and file drags from being mistaken for each other.
      function onTabDragStart(e, id) {
        state.draggingTabId = id;
        e.dataTransfer.setData('application/x-retriever-tab', id);
        e.dataTransfer.effectAllowed = 'move';
      }
      function onTabDragOver(e, id) {
        if (!e.dataTransfer.types.includes('application/x-retriever-tab')) return;
        e.preventDefault();
        const from = state.tabs.findIndex((t) => t.id === state.draggingTabId);
        const to = state.tabs.findIndex((t) => t.id === id);
        if (from === -1 || to === -1 || from === to) return;
        // Swap only past the midpoint, so tabs of unequal width don't flicker.
        const r = e.currentTarget.getBoundingClientRect();
        const past = e.clientX > r.left + r.width / 2;
        if (past !== from < to) return;
        state.tabs.splice(to, 0, ...state.tabs.splice(from, 1));
      }
      function onTabDragEnd() {
        state.draggingTabId = null;
        saveSession();
      }
      function closeTab(id) {
        if (state.tabs.length === 1) return;
        const i = state.tabs.findIndex((t) => t.id === id);
        const closing = state.tabs[i];
        if (closing.id === state.activeTabId) snapshotCurrentTab(closing);
        state.tabs.splice(i, 1);
        if (state.activeTabId === id) {
          const next = state.tabs[Math.max(0, i - 1)];
          state.activeTabId = next.id;
          if (next.rootDir) activateTab(next);
        }
        saveSession();
      }

      // ---------- session persistence ----------
      // Remembers each tab's folder (and the exact subfolder within it) so
      // relaunching the app, or just switching tabs, doesn't require
      // re-navigating to where you were. Also persists the active tab's
      // snapshot (capped) so a cold relaunch can paint instantly too, via
      // the same seeding path activateTab() uses for a live tab switch.
      const SNAPSHOT_PERSIST_CAP = 5000;
      // Called on nearly every navigation, often twice, so writes are batched.
      let sessionTimer = null;
      function saveSession() {
        clearTimeout(sessionTimer);
        sessionTimer = setTimeout(writeSession, 250);
      }
      window.addEventListener('beforeunload', () => { if (sessionTimer) writeSession(); });
      function writeSession() {
        clearTimeout(sessionTimer);
        sessionTimer = null;
        snapshotCurrentTab();
        const activeRoot = activeTab.value && activeTab.value.rootDir;
        window.retriever.saveSession({
          // t.expandedFolders, though assigned as a plain array in
          // snapshotCurrentTab, reads back out of state.tabs (a reactive
          // Proxy) as a reactive-wrapped array — same issue as state.selection
          // above. IPC's structured clone throws on that, so re-flatten here.
          tabs: state.tabs.map((t) => ({ rootDir: t.rootDir, label: t.label, folderFilter: t.folderFilter, expandedFolders: t.expandedFolders ? [...t.expandedFolders] : null, expandedGroups: t.expandedGroups ? [...t.expandedGroups] : null })),
          activeIndex: Math.max(0, state.tabs.findIndex((t) => t.id === state.activeTabId)),
          snapshot: activeRoot ? (tabSnapshots.get(activeRoot) || []).slice(0, SNAPSHOT_PERSIST_CAP) : [],
          // Map doesn't survive JSON.stringify in main, and its values read
          // back off the reactive Proxy — which IPC's structured clone throws
          // on (same reason expandedFolders/selection are re-flattened above).
          // Rebuild as a plain object of plain {mode,dir}.
          folderSorts: Object.fromEntries(
            [...state.folderSorts].map(([p, v]) => [p, { mode: v.mode, dir: v.dir }])
          ),
        });
      }
      async function restoreSession() {
        const session = await window.retriever.loadSession();
        if (!session || !Array.isArray(session.tabs) || session.tabs.length === 0) return;
        if (session.folderSorts && typeof session.folderSorts === 'object') {
          for (const [p, v] of Object.entries(session.folderSorts)) {
            if (v && (v.mode === 'name' || v.mode === 'date') && (v.dir === 'asc' || v.dir === 'desc')) {
              state.folderSorts.set(p, { mode: v.mode, dir: v.dir });
            }
          }
        }
        state.tabs = session.tabs.map((t) => ({
          id: uid('tab'), rootDir: t.rootDir || null, watching: false,
          label: t.label || 'Untitled', folderFilter: t.folderFilter || t.rootDir || null,
          expandedFolders: Array.isArray(t.expandedFolders) ? t.expandedFolders : null,
          expandedGroups: Array.isArray(t.expandedGroups) ? t.expandedGroups : null,
          sheet: defaultSheet(),
        }));
        const active = state.tabs[session.activeIndex] || state.tabs[0];
        state.activeTabId = active.id;
        if (active.rootDir && Array.isArray(session.snapshot) && session.snapshot.length) {
          tabSnapshots.set(active.rootDir, session.snapshot);
        }
        if (active.rootDir) await activateTab(active);
      }

      state.activeTabId = state.tabs[0].id;
      restoreSession();

      // ---------- folder tree ----------
      // Only auto-open the root + its first level of children when this tab
      // has no persisted expansion state yet (a freshly-picked folder) — once
      // a shape has been saved (even an all-collapsed one), respect it as-is
      // instead of forcing folders back open on every relaunch/tab switch.
      const treeAutoExpandDepth = computed(() => (activeTab.value && activeTab.value.expandedFolders) ? 1 : 2);
      const folderTree = computed(() => {
        if (!activeTab.value.watching || !activeTab.value.rootDir) return null;
        const root = { name: basename(activeTab.value.rootDir) || activeTab.value.rootDir, path: activeTab.value.rootDir, children: new Map(), count: 0 };
        for (const f of allFiles.value) {
          root.count += 1;
          let rel = f.dir === activeTab.value.rootDir ? '' : f.dir.slice(activeTab.value.rootDir.length).replace(/^\/+/, '');
          let node = root;
          let curPath = activeTab.value.rootDir;
          if (rel) {
            for (const seg of rel.split('/')) {
              curPath += '/' + seg;
              if (!node.children.has(seg)) node.children.set(seg, { name: seg, path: curPath, children: new Map(), count: 0 });
              node = node.children.get(seg);
              node.count += 1;
            }
          }
        }
        return root;
      });
      // Independent of the image-only fs watcher (see list-subfolders in
      // main/index.js) — lets the tree show a "has subdirs" indicator and
      // the grid show subfolder tiles even for folders with no (tracked)
      // images of their own.
      async function loadSubfolders(dir) {
        if (state.subfoldersCache.has(dir)) return;
        state.subfoldersCache.set(dir, null); // in-flight marker
        try {
          state.subfoldersCache.set(dir, await window.retriever.listSubfolders(dir));
        } catch {
          state.subfoldersCache.set(dir, []);
        }
      }
      // Feeds the "folder has no photos" empty state's note about
      // non-image siblings (raw/video/document files Retriever doesn't
      // read) — fetched alongside the subfolder listing whenever the
      // selected folder changes.
      const otherFilesCache = reactive(new Map());
      async function loadOtherFiles(dir) {
        if (otherFilesCache.has(dir)) return;
        otherFilesCache.set(dir, null);
        try {
          otherFilesCache.set(dir, await window.retriever.listOtherFiles(dir));
        } catch {
          otherFilesCache.set(dir, []);
        }
      }
      const otherFilesNote = computed(() => {
        const list = (state.folderFilter && otherFilesCache.get(state.folderFilter)) || [];
        if (!list.length) return '';
        return list.map((o) => `${o.count} ${o.ext.slice(1).toUpperCase()}`).join(', ');
      });
      // Per-folder sort memory: restore the sort last chosen for this folder
      // (default date/desc if it's never been sorted). The keydown/chip
      // handlers only mutate state.sortMode/sortDir; a watch in onMounted
      // writes changes back into state.folderSorts and persists the session.
      function applyFolderSort(p) {
        const saved = (p && state.folderSorts.get(p)) || DEFAULT_SORT;
        state.sortMode = saved.mode;
        state.sortDir = saved.dir;
      }
      function selectFolder(p) {
        state.folderFilter = p;
        applyFolderSort(p);
        if (activeTab.value) {
          activeTab.value.folderFilter = p;
          activeTab.value.label = basename(p) || p;
        }
        saveSession();
        loadSubfolders(p);
        loadOtherFiles(p);
        // Auto-expand the selected folder and all of its ancestors so the
        // tree reveals its subdirs immediately.
        const root = activeTab.value.rootDir;
        let cur = p;
        while (cur && cur.length >= root.length) {
          state.expandedFolders.add(cur);
          if (cur === root) break;
          const idx = cur.lastIndexOf('/');
          if (idx <= 0) break;
          cur = cur.slice(0, idx);
        }
      }
      const subfolderEntries = computed(() => (state.folderFilter && state.subfoldersCache.get(state.folderFilter)) || []);

      // TIFF can't be decoded by Chromium's <img> tag, so those need a
      // pre-rendered preview from main (see get-image-preview); everything
      // else still loads straight from disk via fileUrl().
      // Each preview is several MB, so only the last few used are kept: enough
      // for a full comparison plus neighbours in the viewer.
      const MAX_PREVIEWS = 10;
      const previewUse = new Map(); // path -> when it was last rendered
      let previewClock = 0;
      const previewLoads = new Map(); // path -> token of the load in progress
      async function loadImagePreview(p) {
        if (previewLoads.has(p)) return;
        const token = {};
        previewLoads.set(p, token);
        const url = await window.retriever.getImagePreview(p).catch(() => '');
        if (previewLoads.get(p) !== token) return; // superseded, see dropPreview
        previewLoads.delete(p);
        setPreview(p, url);
      }
      function setPreview(p, url) {
        previewUse.set(p, ++previewClock);
        state.imagePreviews.set(p, url);
        while (state.imagePreviews.size > MAX_PREVIEWS) {
          let oldest = null;
          for (const q of state.imagePreviews.keys()) {
            if (oldest === null || (previewUse.get(q) || 0) < (previewUse.get(oldest) || 0)) oldest = q;
          }
          dropPreview(oldest);
        }
      }
      function dropPreview(p) {
        previewLoads.delete(p);
        previewUse.delete(p);
        state.imagePreviews.delete(p);
      }
      function previewSrc(p) {
        if (!p || !isTiffPath(p)) return fileUrl(p) + (state.fileRev[p] ? '?r=' + state.fileRev[p] : '');
        const cached = state.imagePreviews.get(p);
        if (cached === undefined) loadImagePreview(p);
        else previewUse.set(p, ++previewClock);
        return cached || '';
      }

      // Small, disk-cached, downscaled thumbnail for grid tiles specifically
      // (see get-thumbnail in main/index.js) — unlike previewSrc above, this
      // never hands the grid a full-resolution file:// URL, TIFF or not.
      // Requests wait here rather than in main, and the most recently rendered
      // go first: after a fast scroll, the tiles on screen don't queue behind
      // everything that was scrolled past.
      const MAX_THUMB_REQUESTS = 8;
      const thumbBatches = []; // one per render, newest last: { paths, next }
      const thumbWanted = new Map(); // path -> the last batch that asked for it
      const thumbLoading = new Set();
      let openBatch = null; // the one the current render is filling
      function requestGridThumb(p) {
        if (thumbLoading.has(p)) return;
        if (!openBatch) {
          openBatch = { paths: [], next: 0 };
          thumbBatches.push(openBatch);
          queueMicrotask(() => { openBatch = null; pumpThumbs(); });
        }
        openBatch.paths.push(p);
        thumbWanted.set(p, openBatch);
      }
      function pumpThumbs() {
        while (thumbLoading.size < MAX_THUMB_REQUESTS && thumbBatches.length) {
          const batch = thumbBatches[thumbBatches.length - 1];
          if (batch.next >= batch.paths.length) { thumbBatches.pop(); continue; }
          const p = batch.paths[batch.next++];
          if (thumbWanted.get(p) === batch) loadGridThumb(p);
        }
      }
      async function loadGridThumb(p) {
        thumbWanted.delete(p);
        thumbLoading.add(p);
        state.staleThumbs.delete(p);
        const thumbPath = await window.retriever.getThumbnail(p).catch(() => null);
        thumbLoading.delete(p);
        state.gridThumbs.set(p, thumbPath ? fileUrl(thumbPath) : '');
        if (state.staleThumbs.has(p)) requestGridThumb(p); // changed again meanwhile
        pumpThumbs();
      }
      // Called when a file's content changed outside the app: its thumbnail is
      // replaced once the new one is ready, its large versions right away.
      function refreshImage(p) {
        state.staleThumbs.add(p);
        dropPreview(p);
        state.fileRev[p] = (state.fileRev[p] || 0) + 1;
        const f = state.files.get(p);
        if (f) { f.info = null; f.dims = null; }
      }
      const refreshTimers = new Map(); // path -> timer, so a file being written is refreshed once
      const rotatedMtimes = new Map(); // path -> mtime of our own rotation, already on screen
      function onFileChanged(p) {
        clearTimeout(refreshTimers.get(p));
        refreshTimers.set(p, setTimeout(() => {
          refreshTimers.delete(p);
          const f = state.files.get(p);
          if (savingPaths.has(p) || (f && rotatedMtimes.get(p) === f.mtimeMs)) return;
          refreshImage(p);
        }, 400));
      }
      // Also used by the viewer's filmstrip cells — those must stay on the
      // cheap, cached thumbnail path, not previewSrc/get-image-preview, which
      // renders a 2000px PNG per call (jumping the worker queue ahead of the
      // grid's thumbnails); firing that per filmstrip cell would starve them.
      function gridThumbSrc(p) {
        if (!p) return '';
        const cached = state.gridThumbs.get(p);
        if (cached === undefined || state.staleThumbs.has(p)) requestGridThumb(p);
        return cached || '';
      }

      // ---------- undo ----------
      // Queued behind tag changes, so it undoes the last one even if that is still
      // being saved, and quick undos of the same file can't overlap.
      function undo() { return queueTagWork(undoLast); }
      async function undoLast() {
        const action = state.undoStack.pop();
        if (!action) { toast('Nothing to undo.', 'notice'); return; }
        if (action.type === 'tags') {
          if (state.files.has(action.path)) {
            // Copied out of the reactive state: IPC can't clone a proxy.
            const tags = await window.retriever.restoreTags(action.path, [...action.prevTags]);
            flushFsEvents();
            const f = state.files.get(action.path);
            if (f) f.tags = tags;
            if (tags.length) persistedTags[action.path] = [...tags];
            else delete persistedTags[action.path];
          }
        } else if (action.type === 'rotate') {
          state.rotations[action.path] = action.prevDeg;
        }
      }

      // ---------- keyboard ----------
      function onKeydown(e) {
        if (e.key === '/' && e.metaKey) { e.preventDefault(); state.shortcutsHeld = true; return; }
        if (state.inlineRenamePath) {
          if (e.key === 'Enter') { commitInlineRename(); }
          if (e.key === 'Escape') { cancelInlineRename(); }
          return;
        }
        if (e.ctrlKey && !e.metaKey && !e.altKey && e.key === 'Tab') {
          e.preventDefault();
          const n = state.tabs.length;
          if (n > 1) {
            const i = state.tabs.findIndex((t) => t.id === state.activeTabId);
            selectTab(state.tabs[(i + (e.shiftKey ? -1 : 1) + n) % n].id);
          }
          return;
        }
        if (isTypingTarget(document.activeElement) && e.key !== 'Escape' && !(e.metaKey && e.key.toLowerCase() === 'f')) return;

        if (e.key === 'Escape') {
          if (state.shortcutsHeld) state.shortcutsHeld = false;
          else if (state.contextMenu.open) state.contextMenu.open = false;
          else if (state.folderContextMenu.open) state.folderContextMenu.open = false;
          else if (state.conflictPrompt.open) answerConflict(null);
          else if (state.folderRenameDialog.open) state.folderRenameDialog.open = false;
          else if (state.fileRenameDialog.open) state.fileRenameDialog.open = false;
          else if (state.folderDeleteDialog.open) state.folderDeleteDialog.open = false;
          else if (state.fileDeleteDialog.open) state.fileDeleteDialog.open = false;
          else if (state.noteClearDialog.open) state.noteClearDialog.open = false;
          else if (state.openEditorDialog.open) state.openEditorDialog.open = false;
          else if (state.tagMenu.open) state.tagMenu.open = false;
          else if (state.renameDialogOpen) state.renameDialogOpen = false;
          else if (state.cleanupDialogOpen) state.cleanupDialogOpen = false;
          else if (state.filterPanelOpen) state.filterPanelOpen = false;
          else if (state.viewMode === 'viewer') backToGrid();
          else if (state.viewMode === 'sheet') switchToBrowse();
          else if (state.selection.length) state.selection = [];
          return;
        }
        if ((e.key === 'Enter' || e.key === ' ') && activePath.value && state.viewMode === 'grid') { e.preventDefault(); openViewer(activePath.value); return; }
        if (!e.metaKey && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'p') { e.preventDefault(); openCompareView(); return; }
        if (!e.metaKey && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'o' && activePath.value) { e.preventDefault(); openSelectionInEditor(); return; }
        // preventDefault also keeps the "n" out of the field being focused.
        if (!e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'n') { e.preventDefault(); editNote(activePath.value); return; }

        if (e.metaKey && e.altKey && e.key === 'ArrowLeft') { e.preventDefault(); openParentFolder(); return; }

        // ⌘→ / ⌘← expand or collapse the active file's group; must precede
        // the plain-arrow handling below, which ignores modifiers.
        if (e.metaKey && !e.altKey && !e.shiftKey && (e.key === 'ArrowRight' || e.key === 'ArrowLeft') && state.viewMode === 'grid') {
          e.preventDefault();
          const gid = activeGroupId.value;
          const expand = e.key === 'ArrowRight';
          if (!gid || state.expandedGroups.has(gid) === expand) return;
          toggleExpand(gid);
          // A collapsed group is represented by its key file.
          if (!expand) selectSingle(groupCover(groupById.value.get(gid)));
          nextTick(() => ensureRowVisible(activePath.value));
          return;
        }

        const order = navOrder.value;
        if (['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key)) {
          e.preventDefault();
          const cur = order.indexOf(activePath.value);
          const delta = e.key === 'ArrowLeft' ? -1 : e.key === 'ArrowRight' ? 1 : e.key === 'ArrowUp' ? -GRID_COLS : GRID_COLS;
          const next = order[Math.min(Math.max(cur + delta, 0), order.length - 1)] || order[0];
          if (next && e.shiftKey && !e.metaKey && !e.altKey && activePath.value) {
            if (!state.selection.includes(selectionAnchor)) selectionAnchor = activePath.value;
            const a = order.indexOf(selectionAnchor);
            const b = order.indexOf(next);
            const step = b >= a ? 1 : -1;
            const range = [];
            for (let k = a; k !== b + step; k += step) range.push(order[k]);
            state.selection = range; // cursor (next) stays last so activePath follows it
            if (state.viewMode === 'grid') ensureRowVisible(next);
          } else if (next) {
            selectSingle(next);
            if (state.viewMode === 'grid') ensureRowVisible(next);
          }
          return;
        }

        if (e.metaKey && e.key === 'a') { e.preventDefault(); selectAll(); return; }
        if (e.metaKey && e.key.toLowerCase() === 'f') { e.preventDefault(); nextTick(() => document.getElementById('search-input')?.focus()); return; }
        if (e.metaKey && e.key.toLowerCase() === 'l') { e.preventDefault(); state.filterPanelOpen = !state.filterPanelOpen; return; }
        if (e.metaKey && e.altKey && e.key.toLowerCase() === 'r') { e.preventDefault(); refreshFolder(); return; }
        if (e.metaKey && e.key.toLowerCase() === 't') { e.preventDefault(); addTab(); return; }
        if (e.metaKey && e.shiftKey && e.key.toLowerCase() === 'c') { e.preventDefault(); toggleSheetView(); return; }
        if (e.metaKey && e.key === 'g' && e.shiftKey) { e.preventDefault(); if (activeGroupId.value) ungroup(activeGroupId.value); return; }
        if (e.metaKey && e.altKey && e.key.toLowerCase() === 'g') { e.preventDefault(); if (activeGroupId.value) addSelectionToGroup(activeGroupId.value); return; }
        if (e.metaKey && e.key === 'g') { e.preventDefault(); groupSelection(); return; }
        if (e.metaKey && e.key.toLowerCase() === 'r' && e.shiftKey) { e.preventDefault(); if (state.selection.length) state.renameDialogOpen = true; return; }
        if (e.metaKey && e.key.toLowerCase() === 'r') { e.preventDefault(); if (activePath.value) startInlineRename(activePath.value); return; }
        if (e.metaKey && e.key.toLowerCase() === 'd') { e.preventDefault(); duplicateFiles(state.selection); return; }
        if (e.metaKey && e.altKey && e.key.toLowerCase() === 'm') { e.preventDefault(); moveOrCopySelection('move'); return; }
        if (e.metaKey && e.altKey && e.key.toLowerCase() === 'c') { e.preventDefault(); moveOrCopySelection('copy'); return; }
        if (e.metaKey && e.key === 'Backspace') { e.preventDefault(); if (state.selection.length) state.cleanupDialogOpen = true; return; }
        if (e.metaKey && e.key.toLowerCase() === 'o' && e.shiftKey) { e.preventDefault(); if (activePath.value) revealInFinder(activePath.value); return; }
        if (e.metaKey && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 's') { e.preventDefault(); saveRotationsToDisk(); return; }
        if (e.metaKey && e.key === 'z') { e.preventDefault(); undo(); return; }
        if (e.metaKey && e.key === ',') { e.preventDefault(); toast('Preferences aren’t implemented in this pass.', 'notice'); return; }
        if (e.metaKey && e.altKey && ['1', '2'].includes(e.key)) {
          e.preventDefault();
          state.sortMode = e.key === '1' ? 'name' : 'date';
          return;
        }
        if (e.metaKey && /^[1-9]$/.test(e.key)) {
          e.preventDefault();
          const idx = Number(e.key) - 1;
          if (state.tabs[idx]) selectTab(state.tabs[idx].id);
          return;
        }
        // preventDefault keeps the Tag menu's accelerator from handling the same
        // press, which would toggle the tag straight back off.
        if (!e.metaKey && Object.hasOwn(TAG_BY_KEY, e.key)) { e.preventDefault(); toggleTagOnSelection(TAG_BY_KEY[e.key]); return; }
        if (!e.metaKey && e.key === '0') { e.preventDefault(); clearTagsForSelection(); return; }
        // [ and ] are handled by the File menu accelerators (see
        // handleMenuAction). On macOS those bare-key accelerators fire even
        // with registerAccelerator:false, so handling them here too rotated
        // twice (180°) per keypress.
        if ((e.key === 'Delete' || e.key === 'Backspace') && !e.metaKey && !e.altKey) { e.preventDefault(); if (state.selection.length) confirmFileDelete(state.selection); return; }
      }
      function onKeyup(e) {
        if (e.key === 'Meta' || e.key === '/') state.shortcutsHeld = false;
      }

      // ---------- native File menu ----------
      // Push the bits of state the menu's enabled flags depend on; main
      // rebuilds the menu from them. Actions come back as ids.
      function handleMenuAction(id) {
        // Bare-key accelerators (1–7, 0, [, ], P, O, N) still reach the menu on
        // macOS while a text field has focus, bypassing onKeydown's typing
        // guard — so skip them here when the user is typing.
        const bareKey = id.startsWith('tag:') || ['rotate-left', 'rotate-right', 'compare', 'open-editor', 'edit-note', 'clean-metadata'].includes(id); // ⌘⌫ edits text too
        if (bareKey && (state.inlineRenamePath || isTypingTarget(document.activeElement))) return;
        switch (id) {
          case 'rotate-left': rotateSelection(-90); break;
          case 'rotate-right': rotateSelection(90); break;
          case 'save-rotation': saveRotationsToDisk(); break;
          case 'rescan': refreshFolder(); break;
          case 'group': groupSelection(); break;
          case 'expand-all-groups': setAllGroupsExpanded(true); break;
          case 'collapse-all-groups': setAllGroupsExpanded(false); break;
          case 'compare': openCompareView(); break;
          case 'tag:clear': clearTagsForSelection(); break;
          case 'rename': if (activePath.value) startInlineRename(activePath.value); break;
          case 'clean-metadata': if (state.selection.length) state.cleanupDialogOpen = true; break;
          case 'open-editor': openSelectionInEditor(); break;
          case 'edit-note': editNote(activePath.value); break;
          default:
            if (id.startsWith('tag:')) toggleTagOnSelection(id.slice(4));
        }
      }
      let stopMenuActions = null;

      onMounted(() => {
        stopMenuActions = window.retriever.onMenuAction(handleMenuAction);
        // Watched as a string, with counts capped where the menu stops caring,
        // so that main only rebuilds the menu when an item would change.
        watch(
          () => JSON.stringify({
            viewMode: state.viewMode,
            hasFolder: !!activeTab.value.rootDir,
            selection: Math.min(state.selection.length, 2),
            comparable: Math.min(comparableSelectionCount.value, 2),
            compare: compareMode.value,
            groups: gridEntries.value.some((e) => e.type === 'group') ? 1 : 0,
          }),
          (menuState) => window.retriever.setMenuState(JSON.parse(menuState)),
          { immediate: true },
        );
        window.addEventListener('keydown', onKeydown);
        window.addEventListener('keyup', onKeyup);
        window.addEventListener('click', () => { state.contextMenu.open = false; state.tagMenu.open = false; state.folderContextMenu.open = false; });

        // .grid-area only exists in the DOM while state.viewMode === 'grid' —
        // its template ref goes null across a grid<->viewer switch, so the
        // observer has to be re-attached (not just created once at mount).
        gridResizeObserver = new ResizeObserver(() => {
          if (gridAreaEl.value) gridViewportHeight.value = gridAreaEl.value.clientHeight;
        });
        watch(gridAreaEl, (el, prevEl) => {
          if (prevEl) gridResizeObserver.unobserve(prevEl);
          // .grid-area unmounts across a grid<->viewer switch, so a fresh
          // element always starts at scrollTop 0 — resync gridScrollTop here,
          // or the virtualized slice stays computed for the old offset and
          // renders nothing at the (now reset) visible scroll position.
          if (el) {
            const restore = restoreGridScroll;
            restoreGridScroll = false;
            const saved = gridScrollTop.value;
            gridScrollTop.value = el.scrollTop; gridViewportHeight.value = el.clientHeight; gridResizeObserver.observe(el);
            if (restore) {
              nextTick(() => {
                if (gridAreaEl.value !== el) return;
                el.scrollTop = saved;
                gridScrollTop.value = el.scrollTop;
                // The viewer may have stepped to a file outside the old view.
                if (activePath.value) ensureRowVisible(activePath.value);
              });
            }
          }
        }, { immediate: true });
        watch(() => [state.thumbSize, renderedEntries.value.length], () => nextTick(measureTileRowExtra), { immediate: true });
        // Keep the viewer's filmstrip centred on the active picture. Also
        // re-runs when the strip's windowed contents shift or the viewer
        // (re)mounts, since a fresh strip starts at scrollLeft 0.
        watch(() => [activePath.value, state.viewMode, compareMode.value, filmstripOrder.value[0]], () => {
          if (state.viewMode !== 'viewer') return;
          const cell = document.querySelector('.filmstrip-cell.current');
          const strip = cell && cell.parentElement;
          if (!strip) return;
          // .filmstrip isn't positioned, so offsetLeft would be relative to
          // an ancestor — measure against the strip's own rect instead.
          const c = cell.getBoundingClientRect();
          const s = strip.getBoundingClientRect();
          strip.scrollLeft += (c.left + c.width / 2) - (s.left + s.width / 2);
        }, { flush: 'post', immediate: true });
        watch(() => activeTab.value && (activeTab.value.folderFilter || activeTab.value.rootDir), (dir) => {
          document.title = dir ? basename(dir) : 'Retriever';
        }, { immediate: true });
        // Persist a sort change against the current folder. Skip no-op writes,
        // and don't record folders left at the default the user never touched.
        watch(() => [state.sortMode, state.sortDir], () => {
          const p = state.folderFilter;
          if (!p) return;
          const cur = state.folderSorts.get(p);
          if (cur && cur.mode === state.sortMode && cur.dir === state.sortDir) return;
          if (!cur && state.sortMode === DEFAULT_SORT.mode && state.sortDir === DEFAULT_SORT.dir) return;
          state.folderSorts.set(p, { mode: state.sortMode, dir: state.sortDir });
          saveSession();
        });
        // Changing page size, orientation or thumbnail size re-derives the
        // grid and re-paginates, which can leave the current page number
        // past the new last page — clamp it back in range.
        watch(() => sheetPages.value.length, (len) => {
          const sheet = activeTab.value.sheet;
          if (sheet.page > len) sheet.page = len;
          if (sheet.page < 1) sheet.page = 1;
        });
      });
      onUnmounted(() => {
        if (stopMenuActions) stopMenuActions();
        window.removeEventListener('keydown', onKeydown);
        window.removeEventListener('keyup', onKeyup);
        if (gridResizeObserver) gridResizeObserver.disconnect();
      });

      // ---------- thumb size slider ----------
      function onSliderPointerDown(e) {
        const track = e.currentTarget;
        function move(ev) {
          const rect = track.getBoundingClientRect();
          const pct = Math.min(1, Math.max(0, (ev.clientX - rect.left) / rect.width));
          state.thumbSize = Math.round(90 + pct * (220 - 90));
        }
        move(e);
        function up() { window.removeEventListener('mousemove', move); window.removeEventListener('mouseup', up); }
        window.addEventListener('mousemove', move);
        window.addEventListener('mouseup', up);
      }

      function onSheetSliderPointerDown(e) {
        const track = e.currentTarget;
        const sheet = activeTab.value.sheet;
        function move(ev) {
          const rect = track.getBoundingClientRect();
          const pct = Math.min(1, Math.max(0, (ev.clientX - rect.left) / rect.width));
          sheet.thumbSize = Math.round(60 + pct * (220 - 60));
        }
        move(e);
        function up() { window.removeEventListener('mousemove', move); window.removeEventListener('mouseup', up); }
        window.addEventListener('mousemove', move);
        window.addEventListener('mouseup', up);
      }

      return {
        state, activeTab, watchingCount, shortenPath, fileUrl, fmtBytes, fmtDate,
        TAGS, tagMeta, orderedTags, extname, basename, stripExt,
        chooseFolder, useDefaultFolder, beginWatch, refreshFolder,
        groupMembership, groupById, allFiles, tagCounts, tagStateRows, toggleTagState, groupStateRows, toggleGroupState, typeCounts, sortedFiles,
        gridEntries, renderedEntries, selectionSet, expandedGroupList, navOrder, filmstripOrder, activePath, activeFile, activeGroupId, systemState,
        compareMode, compareGridDims, comparableSelectionCount, openCompareView, exitCompareToSingle,
        sheetSourceFiles, sheetSelectedSet, sheetStrip, onSheetStripScroll, sheetGrid, sheetDims, sheetPerPage, sheetPages, sheetFilenameStem, sheetCurrentPageFiles,
        switchToSheet, switchToBrowse, toggleSheetView, toggleSheetSelect, selectAllSheetSource,
        clearSheetSelection, resetSheetLayout, sheetStepPage, exportContactSheet, sheetExportLabel, sheetExportPct,
        gridAreaEl, onGridScroll, tileGridPosition, rowHasBox, gridRowHeight, gridRowTemplate, gridTotalRows,
        onTileClick, onGridAreaClick, selectSingle, selectAll, treeAutoExpandDepth, saveSession,
        applyTagToSelection, clearTagsForSelection, pickFromTagMenu,
        onTileDragStart, transferFilesTo, answerConflict, rotateSelection, saveRotationsToDisk, groupSelection, ungroup, toggleExpand, addSelectionToGroup, removeSelectionFromGroup, groupSelectionAction,
        duplicateFiles, startInlineRename, commitInlineRename, cancelInlineRename, commitMassRename, revealInFinder,
        openPrivacySettings,
        moveOrCopySelection, stripMetadataForSelection, openSelectionInEditor, commitOpenInEditor,
        openFileContextMenu, handleContextAction, confirmFileDelete, commitFileDelete,
        openFolderContextMenu, handleFolderContextAction, commitFolderRename, commitFileRename, commitFolderDelete,
        openViewer, backToGrid, stepViewer,
        selectTab, addTab, closeTab, onTabDragStart, onTabDragOver, onTabDragEnd, folderTree, selectFolder, subfolderEntries, loadSubfolders, otherFilesNote, previewSrc, gridThumbSrc,
        noteOf, canNote, showNoteField, saveNote, closeNote, commitNoteClear, onThumbLoad, noteDotStyle,
        undo, onSliderPointerDown, onSheetSliderPointerDown, toast, onImageLoad,
      };
    },
    template: `
    <div class="app-window">
      <!-- title bar -->
      <div class="titlebar">
        <div class="brand"><app-mark :size="18"></app-mark><span class="brand-name">Retriever</span></div>
        <div class="tabstrip">
          <div v-for="t in state.tabs" :key="t.id" class="tab" :class="{ active: t.id === state.activeTabId, dragging: t.id === state.draggingTabId }" @click="selectTab(t.id)"
               draggable="true" @dragstart="onTabDragStart($event, t.id)" @dragover="onTabDragOver($event, t.id)" @drop.prevent @dragend="onTabDragEnd">
            <span v-if="t.watching" class="tab-dot"></span>
            <span class="tab-label">{{ state.viewMode === 'viewer' && t.id === state.activeTabId && activeFile ? (t.label + ' — ' + activeFile.name) : t.label }}</span>
            <span class="tab-close" @click.stop="closeTab(t.id)">×</span>
          </div>
          <div class="tab-add" @click="addTab">+</div>
        </div>
        <div class="watch-indicator" :class="{ amber: state.receipt.amber }">
          <span class="dot-glow" :class="{ amber: state.receipt.amber }"></span>
          <span>{{ watchingCount === 0 ? 'not watching' : ('watching ' + watchingCount + ' folder' + (watchingCount === 1 ? '' : 's')) }}</span>
        </div>
      </div>

      <!-- GRID MODE -->
      <template v-if="state.viewMode === 'grid'">
        <div class="toolbar">
          <div class="view-switch">
            <span class="opt active" @click="switchToBrowse">Browse</span>
            <span class="opt" @click="switchToSheet">Contact Sheet</span>
          </div>
          <div class="vdivider"></div>
          <div class="breadcrumb">
            <template v-if="activeTab.rootDir">
              <template v-for="(seg, i) in shortenPath(activeTab.rootDir).split('/').filter(Boolean)" :key="i">
                <span class="sep" v-if="i > 0">/</span>
                <span :class="i === shortenPath(activeTab.rootDir).split('/').filter(Boolean).length - 1 ? 'current' : ''">{{ seg }}</span>
              </template>
            </template>
            <span v-else style="color:#5f5c5a">no folder selected</span>
          </div>
          <div class="vdivider"></div>
          <div class="chip-row">
            <div class="chip" :class="{ disabled: !state.selection.length }"><span @click="rotateSelection(-90)">↺</span><span>Rotate</span><span @click="rotateSelection(90)">↻</span></div>
            <div class="chip" :class="{ disabled: !state.selection.length }" title="Write pending rotation into the file(s)" @click="saveRotationsToDisk">Save rotation</div>
            <div class="chip" title="Rescan folder (⌘⌥R)" @click="refreshFolder">↻ Rescan</div>
            <div class="chip" :class="{ disabled: state.selection.length < 2, accent: state.selection.length >= 2 }" @click="groupSelection">Group {{ state.selection.length }}</div>
            <div class="chip" :class="{ disabled: comparableSelectionCount < 2, accent: comparableSelectionCount >= 2 }" @click="openCompareView">Compare <span style="color:#7d7a77;font-family:'Geist Mono',ui-monospace,monospace">P</span></div>
            <div class="chip" :class="{ disabled: !state.selection.length }" @click.stop="state.tagMenu.open = true; state.tagMenu.x = 190; state.tagMenu.y = 74">Tag ▾</div>
            <div class="chip" :class="{ disabled: state.selection.length !== 1 }" @click="startInlineRename(activePath)">Rename…</div>
            <div class="chip" :class="{ disabled: !state.selection.length }" @click="state.cleanupDialogOpen = true">Clean metadata</div>
          </div>
          <div class="spacer"></div>
          <div class="search-field">
            <svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="#6e6b68" stroke-width="1.6"><circle cx="6.6" cy="6.6" r="4.4"/><path d="M10 10l3.4 3.4"/></svg>
            <input id="search-input" v-model="state.search" placeholder="search filenames" />
          </div>
          <div class="chip" @click="state.filterPanelOpen = !state.filterPanelOpen">Filter <span class="chip-count" v-if="state.filters.tags.size + state.filters.types.size || state.filters.tagState || state.filters.groupState">{{ state.filters.tags.size + state.filters.types.size + (state.filters.tagState ? 1 : 0) + (state.filters.groupState ? 1 : 0) }}</span></div>
          <div class="chip" title="Switch sort field (⌥⌘1 name, ⌥⌘2 date)" @click="state.sortMode = state.sortMode === 'name' ? 'date' : 'name'">Sort: {{ state.sortMode === 'name' ? 'Name' : 'Date' }}</div>
          <div class="chip" :title="state.sortDir === 'asc' ? 'Ascending — click for descending' : 'Descending — click for ascending'" @click="state.sortDir = state.sortDir === 'asc' ? 'desc' : 'asc'">{{ state.sortDir === 'asc' ? '↑' : '↓' }}</div>
          <div class="size-slider-group">
            <svg width="10" height="10" viewBox="0 0 12 12" fill="#6e6b68" @click="state.thumbSize = 90"><rect x="0" y="0" width="5" height="5"/><rect x="7" y="0" width="5" height="5"/><rect x="0" y="7" width="5" height="5"/><rect x="7" y="7" width="5" height="5"/></svg>
            <div class="size-slider" @mousedown="onSliderPointerDown">
              <div class="fill" :style="{ width: (((state.thumbSize - 90) / 130) * 100) + '%' }"></div>
              <div class="knob" :style="{ left: (((state.thumbSize - 90) / 130) * 100) + '%' }"></div>
            </div>
            <svg width="14" height="14" viewBox="0 0 14 14" fill="#6e6b68" @click="state.thumbSize = 220"><rect x="0" y="0" width="14" height="14"/></svg>
          </div>
        </div>

        <div class="body-split">
          <!-- tree -->
          <div class="tree">
            <div class="tree-label">Places</div>
            <div class="tree-rows" v-if="folderTree">
              <tree-node :node="folderTree" :active-path="state.folderFilter || activeTab.rootDir"
                         :subfolders="state.subfoldersCache" :expanded="state.expandedFolders" :load-subfolders="loadSubfolders" :auto-expand-depth="treeAutoExpandDepth"
                         :persist-expansion="saveSession" @select="selectFolder" @contextmenu="openFolderContextMenu" @drop-files="(paths, dest) => transferFilesTo('move', paths, dest)"></tree-node>
            </div>
            <div class="tree-rows" v-else><div class="tree-row dim" style="cursor:default">no folder watched</div></div>
            <div class="tree-label">Tags</div>
            <div class="tree-rows">
              <div v-for="t in TAGS" :key="t.name" class="tree-row" :class="{ 'tag-current': state.filters.tags.has(t.name) }"
                   @click="state.filters.tags.has(t.name) ? state.filters.tags.delete(t.name) : state.filters.tags.add(t.name)">
                <span class="tree-swatch" :style="{ background: t.var }"></span><span class="name">{{ t.name }}</span>
                <span class="count">{{ tagCounts[t.name] }}</span>
              </div>
              <div v-for="r in tagStateRows" :key="r.name" class="tree-row" :class="{ 'tag-current': state.filters.tagState === r.name }"
                   @click="toggleTagState(r.name)">
                <span class="tree-swatch" :class="'swatch-' + r.name"></span><span class="name">{{ r.name }}</span>
                <span class="count">{{ r.count }}</span>
              </div>
            </div>
            <div class="tree-label">Groups</div>
            <div class="tree-rows">
              <div v-for="r in groupStateRows" :key="r.name" class="tree-row" :class="{ 'tag-current': state.filters.groupState === r.name }"
                   @click="toggleGroupState(r.name)">
                <span class="tree-swatch" :class="'swatch-' + r.name"></span><span class="name">{{ r.name }}</span>
                <span class="count">{{ r.count }}</span>
              </div>
            </div>
            <div class="tree-receipt" :class="{ amber: state.receipt.amber }">
              <div>{{ state.receipt.line1 }}</div>
              <div class="delta">{{ state.receipt.line2 }}</div>
            </div>
          </div>

          <!-- grid / system states -->
          <div class="grid-area" ref="gridAreaEl" @scroll="onGridScroll" :style="{ '--cols': 6, '--thumb-h': state.thumbSize + 'px' }" @click="onGridAreaClick">

            <template v-if="systemState === 'no-folder'">
              <div class="state-pane">
                <div class="state-caption">No folder chosen</div>
                <div class="state-body">
                  <app-mark :size="34" fill="#3a3733"></app-mark>
                  <div class="state-title">Point Retriever at a folder</div>
                  <div class="state-copy">It watches everything inside it from then on. No import step.</div>
                  <div class="state-actions">
                    <div class="btn-accent-block" style="flex:none;padding:6px 12px" @click="chooseFolder">Choose folder…</div>
                    <div class="btn-ghost" @click="useDefaultFolder">Use ~/Pictures</div>
                  </div>
                </div>
              </div>
            </template>

            <template v-else-if="systemState === 'permission-denied'">
              <div class="state-pane">
                <div class="state-caption">Permission denied</div>
                <div class="state-body tight">
                  <div class="danger-banner">macOS won't let Retriever read this folder</div>
                  <div class="state-copy hl">{{ state.permissionDenied.path }}</div>
                  <div class="state-copy">Grant access under Privacy &amp; Security → Files and Folders. The watch resumes on its own.</div>
                  <div class="state-actions" style="margin-top:auto">
                    <div class="btn-accent-block" style="flex:none;padding:6px 12px" @click="openPrivacySettings">Open settings</div>
                    <div class="btn-ghost" @click="chooseFolder">Retry</div>
                  </div>
                </div>
              </div>
            </template>

            <template v-else-if="systemState === 'indexing'">
              <div class="state-pane">
                <div class="state-caption">First index · thumbnails decoding</div>
                <div class="state-body tight">
                  <div class="mini-grid">
                    <div class="mini-cell" v-for="i in 4" :key="i">
                      <img v-if="allFiles[i-1]" :src="gridThumbSrc(allFiles[i-1].path)" />
                    </div>
                  </div>
                  <div class="progress-row">
                    <div class="progress-labels"><span>indexing…</span><span>{{ state.indexing.seen }} found</span></div>
                    <div class="progress-track"><div class="progress-fill" style="right:38%"></div></div>
                  </div>
                  <div class="state-copy">Browsing works now — thumbnails fill in behind you.</div>
                </div>
              </div>
            </template>

            <template v-else-if="systemState === 'no-photos'">
              <div class="state-pane">
                <div class="state-caption">Folder has no photos</div>
                <div class="state-body">
                  <div class="state-title">Nothing here yet</div>
                  <div class="state-copy">This folder doesn't hold any photos Retriever reads yet.<template v-if="otherFilesNote"> It has {{ otherFilesNote }} — files Retriever doesn't read.</template></div>
                  <div class="state-live-line"><span style="width:6px;height:6px;border-radius:50%;background:#7ac47a;display:inline-block"></span>watching — drop files in and they appear</div>
                  <div class="drop-target-full">drop photos here</div>
                </div>
              </div>
            </template>

            <template v-else-if="systemState === 'empty-folder'">
              <div class="state-pane">
                <div class="state-caption">Folder has no photos</div>
                <div class="state-body">
                  <div class="state-title">Nothing directly in this folder</div>
                  <div class="state-copy">No photos here — check the tree on the left for subfolders.</div>
                </div>
              </div>
            </template>

            <template v-else-if="systemState === 'filtered-empty'">
              <div class="state-pane">
                <div class="state-caption">Filtered to nothing</div>
                <div class="state-body">
                  <div class="state-title">0 of {{ allFiles.length }} match</div>
                  <div style="display:flex;flex-wrap:wrap;gap:6px;font-size:11px;font-family:'Geist Mono',ui-monospace,monospace">
                    <span class="filter-chip" v-for="t in state.filters.tags" :key="t">tag: {{ t }}</span><span class="filter-chip" v-if="state.filters.tagState">{{ state.filters.tagState }}</span><span class="filter-chip" v-if="state.filters.groupState">{{ state.filters.groupState }}</span>
                    <span class="filter-chip" v-for="ty in state.filters.types" :key="ty">type: {{ ty }}</span>
                    <span class="filter-chip" v-if="state.search">name: {{ state.search }}</span>
                  </div>
                  <div class="state-copy">Try removing a filter to bring files back.</div>
                  <div class="state-actions">
                    <div class="btn-ghost" @click="state.filters.tags.clear(); state.filters.types.clear(); state.filters.tagState = ''; state.filters.groupState = ''; state.search = ''">Clear filters</div>
                    <div class="btn-ghost" @click="state.filterPanelOpen = true">Edit filter</div>
                  </div>
                </div>
              </div>
            </template>

            <template v-else>
              <div class="filter-line" v-if="state.filters.tags.size || state.filters.tagState || state.filters.groupState || state.filters.types.size || state.search">
                <span class="label">filter:</span>
                <span class="filter-chip" v-for="t in state.filters.tags" :key="t">tag: {{ t }}</span><span class="filter-chip" v-if="state.filters.tagState">{{ state.filters.tagState }}</span><span class="filter-chip" v-if="state.filters.groupState">{{ state.filters.groupState }}</span>
                <span class="filter-chip" v-for="ty in state.filters.types" :key="ty">type: {{ ty }}</span>
                <span>· {{ sortedFiles.length }} of {{ allFiles.length }} shown</span>
              </div>

              <div class="subfolder-row" v-if="subfolderEntries.length">
                <div class="tile subfolder-tile" v-for="f in subfolderEntries" :key="f.path" @click="selectFolder(f.path)">
                  <div class="tile-thumb subfolder-icon">▸</div>
                  <div class="tile-name"><span class="fname">{{ f.name }}</span></div>
                </div>
              </div>

              <div class="tile-grid" :style="{ '--row-h': gridRowHeight + 'px', gridTemplateRows: gridRowTemplate }">
                <template v-for="(entry, i) in renderedEntries" :key="entry.type === 'group' ? entry.group.id : entry.file.path">

                  <div v-if="entry.type === 'file'" class="tile" draggable="true" @dragstart="onTileDragStart($event, entry.file.path)" :style="tileGridPosition(i)" :class="{ 'box-pad': rowHasBox(i), selected: selectionSet.has(entry.file.path), new: state.newPaths.has(entry.file.path) }"
                       @click="onTileClick($event, entry.file.path)" @dblclick="openViewer(entry.file.path)"
                       @contextmenu="openFileContextMenu($event, entry.file.path)">
                    <div class="tile-thumb">
                      <img draggable="false" loading="lazy" :src="gridThumbSrc(entry.file.path)" :style="{ transform: 'rotate(' + (state.rotations[entry.file.path] || 0) + 'deg)' }" @load="onThumbLoad(entry.file.path, $event)" />
                      <span v-if="noteOf(entry.file.path)" class="note-dot" v-dot-shade="state.rotations[entry.file.path]" :style="noteDotStyle(entry.file.path)"></span>
                    </div>
                    <div v-if="state.inlineRenamePath === entry.file.path" class="tile-rename" @click.stop>
                      <input v-model="state.inlineRenameValue" @keydown.enter.stop="commitInlineRename" @keydown.esc.stop="cancelInlineRename" @blur="commitInlineRename" v-focus />
                    </div>
                    <div v-else class="tile-name">
                      <span v-if="state.newPaths.has(entry.file.path)" class="new-flag">new</span>
                      <template v-else><span v-for="t in orderedTags(entry.file.tags)" :key="t" class="swatch" :style="{ background: tagMeta(t).var }"></span></template>
                      <span class="fname">{{ entry.file.name }}</span>
                    </div>
                  </div>

                  <div v-else-if="entry.expanded" class="group-wrap" :style="tileGridPosition(i)">
                   <div class="group-actions">
                     <span v-if="groupSelectionAction(entry.group.id) === 'add'" @click="addSelectionToGroup(entry.group.id)">add selection</span>
                     <span v-else-if="groupSelectionAction(entry.group.id) === 'remove'" @click="removeSelectionFromGroup(entry.group.id)">ungroup selection</span>
                     <span @click="toggleExpand(entry.group.id)">collapse</span>
                     <span @click="ungroup(entry.group.id)">ungroup</span>
                   </div>
                   <div class="group-band">
                    <span class="group-count">{{ entry.count }} images</span>
                    <div class="tile-grid" :style="{ '--row-h': 'auto', '--cols': Math.min(entry.members.length, 6) }">
                      <div v-for="p in entry.members" :key="p" class="tile" draggable="true" @dragstart="onTileDragStart($event, p)"
                           :class="{ selected: selectionSet.has(p) }" @click="onTileClick($event, p)" @dblclick="openViewer(p)" @contextmenu="openFileContextMenu($event, p)">
                        <div class="tile-thumb">
                          <img draggable="false" :src="gridThumbSrc(p)" :style="{ transform: 'rotate(' + (state.rotations[p] || 0) + 'deg)' }" @load="onThumbLoad(p, $event)" />
                          <span v-if="noteOf(p)" class="note-dot" v-dot-shade="state.rotations[p]" :style="noteDotStyle(p)"></span>
                        </div>
                        <div v-if="state.inlineRenamePath === p" class="tile-rename" @click.stop @dblclick.stop>
                          <input v-model="state.inlineRenameValue" @keydown.enter.stop="commitInlineRename" @keydown.esc.stop="cancelInlineRename" @blur="commitInlineRename" v-focus />
                        </div>
                        <div v-else class="tile-name">
                          <span v-for="t in orderedTags(state.files.get(p).tags)" :key="t" class="swatch" :style="{ background: tagMeta(t).var }"></span>
                          <span class="fname">{{ state.files.get(p).name }}</span>
                        </div>
                      </div>
                    </div>
                  </div>
                  </div>

                  <div v-else class="tile" draggable="true" @dragstart="onTileDragStart($event, entry.cover)" :style="tileGridPosition(i)" :class="{ 'box-pad': rowHasBox(i), selected: selectionSet.has(entry.cover) }" @click="onTileClick($event, entry.cover)" @contextmenu="openFileContextMenu($event, entry.cover)">
                    <div class="tile-stack">
                      <div class="stack-card">
                        <div class="layer layer1"></div>
                        <div class="layer layer2"></div>
                        <div class="front mosaic" :class="'n' + entry.coverPaths.length">
                          <div v-for="p in entry.coverPaths" :key="p" class="cell" :class="{ sideways: (state.rotations[p] || 0) % 180 !== 0 }">
                            <img draggable="false" loading="lazy" :src="gridThumbSrc(p)" :style="{ '--rot': (state.rotations[p] || 0) + 'deg' }" />
                          </div>
                        </div>
                        <span v-if="entry.group.memberPaths.some(noteOf)" class="note-dot"></span>
                        <div class="stack-pill" @click.stop="toggleExpand(entry.group.id)">▸ {{ entry.count }}</div>
                      </div>
                    </div>
                    <div class="tile-group-name">{{ entry.group.name }} ⌗</div>
                  </div>

                </template>

                <!-- Explicit rows for auto-flowing content below the virtualized
                     tiles: without a fixed grid-row, CSS grid would drop these
                     into whatever earlier row is currently unoccupied (i.e. any
                     scrolled-past virtualized row), not visually below the grid. -->
                <div class="grid-sizer" :style="{ gridColumn: 1, gridRow: gridTotalRows + 1 }"></div>
              </div>
            </template>

            <context-menu v-if="state.contextMenu.open" :x="state.contextMenu.x" :y="state.contextMenu.y"
                           :can-group="state.selection.length >= 2" :can-note="canNote(state.contextMenu.targetPath)" :has-note="!!noteOf(state.contextMenu.targetPath)" @action="handleContextAction"></context-menu>
            <tag-menu v-if="state.tagMenu.open" :x="state.tagMenu.x" :y="state.tagMenu.y" @pick="pickFromTagMenu" @click.stop></tag-menu>
          </div>

          <filter-panel v-if="state.filterPanelOpen" :filters="state.filters" :counts="{ byTag: tagCounts, byType: typeCounts }"
                         :tag-state-rows="tagStateRows" :group-state-rows="groupStateRows"
                         :total-shown="sortedFiles.length" :total-all="allFiles.length"
                         @tag-state="toggleTagState" @group-state="toggleGroupState"
                         @apply="state.filterPanelOpen = false" @reset="state.filters.tags.clear(); state.filters.types.clear(); state.filters.tagState = ''; state.filters.groupState = '';"
                         @close="state.filterPanelOpen = false"></filter-panel>
        </div>

        <!-- info strip -->
        <div class="info-strip" v-if="activeFile">
          <div class="info-thumb"><img :src="gridThumbSrc(activeFile.path)" /></div>
          <div class="info-main">
            <div class="info-head">
              <span class="info-name">{{ activeFile.name }}</span>
              <span class="info-path">{{ shortenPath(activeFile.dir) }}</span>
              <span class="tag-pills">
                <span v-for="t in orderedTags(activeFile.tags)" :key="t" class="tag-pill" :class="tagMeta(t).className">{{ t }}</span>
                <span class="tag-pill add-tag" @click.stop="state.tagMenu.open = true; state.tagMenu.x = 300; state.tagMenu.y = 250">+ tag</span>
              </span>
            </div>
            <div class="meta-grid">
              <div><div class="meta-label">dimensions</div><div class="meta-value">{{ activeFile.dims ? (activeFile.dims.w + ' × ' + activeFile.dims.h) : '—' }}</div></div>
              <div><div class="meta-label">size</div><div class="meta-value">{{ fmtBytes(activeFile.info && activeFile.info.size) }}</div></div>
              <div><div class="meta-label">format</div><div class="meta-value">{{ extname(activeFile.path).toUpperCase() }}</div></div>
              <div><div class="meta-label">modified</div><div class="meta-value">{{ fmtDate(activeFile.info && activeFile.info.mtimeMs) }}</div></div>
              <div><div class="meta-label">group</div><div class="meta-value accent">{{ activeGroupId ? (groupById.get(activeGroupId).name + ' (' + groupById.get(activeGroupId).memberPaths.length + ')') : '—' }}</div></div>
            </div>
            <note-field v-if="showNoteField(activePath)" :key="activePath"
                          :path="activePath" :text="noteOf(activePath)" :autofocus="state.noteEditPath === activePath"
                          :unsaved="state.noteDrafts.get(activePath)" :save="saveNote" :close="closeNote"></note-field>
          </div>
          <div class="info-actions">
            <div class="info-btn">All metadata ▾</div>
            <div class="info-btn danger" @click="state.cleanupDialogOpen = true">Remove all metadata</div>
            <div class="info-btn" @click="revealInFinder(activeFile.path)">Reveal in Finder</div>
          </div>
        </div>

        <!-- status bar -->
        <div class="statusbar">
          <span>{{ sortedFiles.length }} items · {{ state.selection.length }} selected</span>
          <span>{{ state.groups.length }} groups</span>
          <span class="live"><span class="live-dot" :class="{ amber: state.receipt.amber }"></span>{{ activeTab.watching ? (state.receipt.amber ? 'watch interrupted' : 'live') : 'idle' }}</span>
          <span>⌘/ shortcuts</span>
        </div>
      </template>

      <!-- VIEWER MODE -->
      <template v-else-if="state.viewMode === 'viewer'">
        <div class="toolbar">
          <div class="chip" @click="backToGrid">← Back to grid <span style="color:#7d7a77;font-family:'Geist Mono',ui-monospace,monospace">esc</span></div>
          <div class="vdivider"></div>
          <template v-if="compareMode">
            <div class="chip accent">Compare · {{ state.comparePaths.length }}-up</div>
          </template>
          <template v-else>
            <div class="chip accent">Fit width</div>
            <div class="chip">Fit screen</div>
            <div class="chip">100%</div>
            <div class="chip"><span @click="rotateSelection(-90)">↺</span> Rotate <span @click="rotateSelection(90)">↻</span></div>
            <div class="chip" title="Write pending rotation into the file(s)" @click="saveRotationsToDisk">Save rotation</div>
            <div class="chip" @click.stop="state.tagMenu.open = true; state.tagMenu.x = 300; state.tagMenu.y = 60">Tag ▾</div>
            <div class="chip" @click="openSelectionInEditor">Open in Editor</div>
          </template>
          <div class="spacer"></div>
          <template v-if="!compareMode">
            <span style="font-family:'Geist Mono',ui-monospace,monospace;color:#8f8c89">{{ navOrder.indexOf(activePath) + 1 }} / {{ navOrder.length }}</span>
            <div style="display:flex;gap:2px">
              <div class="chip" style="width:26px;justify-content:center;padding:0" @click="stepViewer(-1)">‹</div>
              <div class="chip" style="width:26px;justify-content:center;padding:0" @click="stepViewer(1)">›</div>
            </div>
          </template>
        </div>

        <div class="body-split">
          <div class="tree">
            <div class="tree-label">Places</div>
            <div class="tree-rows" v-if="folderTree">
              <tree-node :node="folderTree" :active-path="state.folderFilter || activeTab.rootDir"
                         :subfolders="state.subfoldersCache" :expanded="state.expandedFolders" :load-subfolders="loadSubfolders" :auto-expand-depth="treeAutoExpandDepth"
                         :persist-expansion="saveSession" @select="selectFolder" @contextmenu="openFolderContextMenu" @drop-files="(paths, dest) => transferFilesTo('move', paths, dest)"></tree-node>
            </div>
            <div class="tree-receipt"><div>{{ state.receipt.line1 }}</div><div class="delta">{{ state.receipt.line2 }}</div></div>
          </div>

          <template v-if="compareMode">
            <div class="viewer-body">
              <div class="viewer-compare-grid" :style="{ gridTemplateColumns: 'repeat(' + compareGridDims.cols + ', 1fr)', gridTemplateRows: 'repeat(' + compareGridDims.rows + ', 1fr)' }">
                <div class="viewer-compare-cell" v-for="p in state.comparePaths" :key="p" :class="{ targeted: state.selection.length === 1 && state.selection[0] === p }" @click="exitCompareToSingle(p)" @contextmenu="openFileContextMenu($event, p)" :title="p">
                  <img :src="previewSrc(p)" :style="{ transform: 'rotate(' + (state.rotations[p] || 0) + 'deg)' }" />
                </div>
              </div>
              <div class="filmstrip">
                <div class="filmstrip-cell" v-for="p in filmstripOrder" :key="p" :class="{ comparing: state.comparePaths.includes(p) }" @click="exitCompareToSingle(p)">
                  <img v-if="state.files.get(p)" loading="lazy" :src="gridThumbSrc(p)" />
                </div>
              </div>
            </div>
          </template>
          <template v-else-if="activeFile">
            <div class="viewer-body">
              <div class="viewer-stage">
                <img :src="previewSrc(activeFile.path)" :style="{ transform: 'rotate(' + (state.rotations[activeFile.path] || 0) + 'deg)' }" @load="onImageLoad(activeFile, $event)" @contextmenu="openFileContextMenu($event, activeFile.path)" />
              </div>
              <div class="filmstrip">
                <div class="filmstrip-cell" v-for="p in filmstripOrder" :key="p" :class="{ current: p === activePath }" @click="selectSingle(p)">
                  <img v-if="state.files.get(p)" loading="lazy" :src="gridThumbSrc(p)" />
                </div>
              </div>
            </div>
          </template>

          <context-menu v-if="state.contextMenu.open" :x="state.contextMenu.x" :y="state.contextMenu.y"
                         :can-group="state.selection.length >= 2" :can-note="!compareMode && canNote(state.contextMenu.targetPath)" :has-note="!!noteOf(state.contextMenu.targetPath)" @action="handleContextAction"></context-menu>
          <tag-menu v-if="state.tagMenu.open" :x="state.tagMenu.x" :y="state.tagMenu.y" @pick="pickFromTagMenu" @click.stop></tag-menu>
        </div>

        <div class="info-strip viewer" v-if="compareMode">
          <div style="display:flex;flex-direction:column;gap:6px;min-width:250px">
            <div class="info-name">Comparing {{ state.comparePaths.length }} images</div>
            <div class="info-path">Click a tile to view it full-size · esc to exit compare</div>
          </div>
        </div>
        <div class="info-strip viewer" v-else-if="activeFile">
          <div style="display:flex;flex-direction:column;gap:6px;min-width:250px">
            <div class="info-name">{{ activeFile.name }}</div>
            <div class="info-path">{{ shortenPath(activeFile.dir) }}</div>
            <div class="tag-pills" style="margin-left:0">
              <span v-for="t in orderedTags(activeFile.tags)" :key="t" class="tag-pill" :class="tagMeta(t).className">{{ t }}</span>
            </div>
          </div>
          <div class="info-main">
          <div class="meta-grid cols-4">
            <div><div class="meta-label">dimensions</div><div class="meta-value">{{ activeFile.dims ? (activeFile.dims.w + ' × ' + activeFile.dims.h) : '—' }}</div></div>
            <div><div class="meta-label">size</div><div class="meta-value">{{ fmtBytes(activeFile.info && activeFile.info.size) }}</div></div>
            <div><div class="meta-label">modified</div><div class="meta-value">{{ fmtDate(activeFile.info && activeFile.info.mtimeMs) }}</div></div>
            <div><div class="meta-label">orientation</div><div class="meta-value">{{ state.rotations[activeFile.path] ? ('rotated ' + state.rotations[activeFile.path] + '° cw') : 'as shot' }}</div></div>
          </div>
          <note-field v-if="showNoteField(activePath)" :key="activePath"
                          :path="activePath" :text="noteOf(activePath)" :autofocus="state.noteEditPath === activePath"
                          :unsaved="state.noteDrafts.get(activePath)" :save="saveNote" :close="closeNote"></note-field>
          </div>
        </div>
        <div class="statusbar">
          <span v-if="compareMode">comparing {{ state.comparePaths.length }} images</span>
          <span v-else>{{ navOrder.indexOf(activePath) + 1 }} of {{ navOrder.length }}</span>
          <span class="live"><span class="live-dot"></span>live</span>
          <span>⌘/ shortcuts</span>
        </div>
      </template>

      <!-- CONTACT SHEET MODE -->
      <template v-else-if="state.viewMode === 'sheet'">
        <div class="toolbar">
          <div class="view-switch">
            <span class="opt" @click="switchToBrowse">Browse</span>
            <span class="opt active" @click="switchToSheet">Contact Sheet</span>
          </div>
          <div class="vdivider"></div>
          <div class="breadcrumb">
            <template v-for="(seg, i) in shortenPath(state.folderFilter || activeTab.rootDir).split('/').filter(Boolean)" :key="i">
              <span class="sep" v-if="i > 0">/</span><span>{{ seg }}</span>
            </template>
          </div>
          <div class="spacer"></div>
          <span style="font-size:11px;color:#6e6b68;font-family:'Geist Mono',ui-monospace,monospace;white-space:nowrap">{{ activeTab.sheet.selected.length }} of {{ sheetSourceFiles.length }} on sheet · {{ sheetPages.length }} page{{ sheetPages.length === 1 ? '' : 's' }}</span>
          <div class="chip" @click="resetSheetLayout">Reset layout</div>
        </div>

        <div class="body-split">
          <div class="tree" style="width:208px">
            <div class="tree-label">Source folder</div>
            <div class="tree-rows" v-if="folderTree">
              <tree-node :node="folderTree" :active-path="state.folderFilter || activeTab.rootDir"
                         :subfolders="state.subfoldersCache" :expanded="state.expandedFolders" :load-subfolders="loadSubfolders" :auto-expand-depth="treeAutoExpandDepth"
                         :persist-expansion="saveSession" @select="selectFolder"></tree-node>
            </div>
            <div class="tree-label">Include</div>
            <div class="tree-rows">
              <div class="fp-check-row compact" @click="activeTab.sheet.onlyTaggedSelect = !activeTab.sheet.onlyTaggedSelect">
                <span class="checkbox" :class="{ checked: activeTab.sheet.onlyTaggedSelect }">✓</span>
                Only tagged <span style="color:var(--accent-text)">select</span>
              </div>
              <div class="fp-check-row compact" @click="activeTab.sheet.includeSubfolders = !activeTab.sheet.includeSubfolders">
                <span class="checkbox" :class="{ checked: activeTab.sheet.includeSubfolders }">✓</span>Subfolders
              </div>
            </div>
            <div class="tree-receipt">
              <div>{{ sheetSourceFiles.length }} images</div>
              <div class="delta">thumbs cached</div>
            </div>
          </div>

          <div class="sheet-preview">
            <div class="sheet-stage"><div class="sheet-page" :style="{ '--ar': sheetDims.w / sheetDims.h, aspectRatio: sheetDims.w + ' / ' + sheetDims.h, background: activeTab.sheet.bg }">
              <div class="sheet-grid" :style="{ gridTemplateColumns: 'repeat(' + sheetGrid.cols + ', 1fr)', gridTemplateRows: 'repeat(' + sheetGrid.rows + ', 1fr)' }">
                <div class="sheet-cell" v-for="f in sheetCurrentPageFiles" :key="f.path">
                  <div class="sheet-cell-thumb"><img :src="gridThumbSrc(f.path)" /></div>
                  <div class="sheet-cap" v-if="activeTab.sheet.captionOn" :style="{ color: activeTab.sheet.captionColor }">{{ stripExt(f.name) }}</div>
                </div>
              </div>
            </div></div>
            <div class="sheet-paginator">
              <div class="pg-btn" :class="{ disabled: activeTab.sheet.page <= 1 }" @click="sheetStepPage(-1)">‹</div>
              <span>Page <input class="pg-num" :value="activeTab.sheet.page" @change="activeTab.sheet.page = Math.min(Math.max(1, Number($event.target.value) || 1), sheetPages.length)" /> of {{ sheetPages.length }}</span>
              <span class="pg-info">{{ sheetPerPage }} per page · {{ sheetCurrentPageFiles.length }} on page {{ activeTab.sheet.page }}</span>
              <div class="pg-btn" :class="{ disabled: activeTab.sheet.page >= sheetPages.length }" @click="sheetStepPage(1)">›</div>
            </div>
          </div>

          <div class="sheet-controls">
            <div class="ctrl-section">
              <div class="fp-section-label">Page</div>
              <div class="seg-control">
                <span class="seg-opt" :class="{ active: activeTab.sheet.pageSize === 'letter' }" @click="activeTab.sheet.pageSize = 'letter'">8.5 × 11</span>
                <span class="seg-opt" :class="{ active: activeTab.sheet.pageSize === 'a4' }" @click="activeTab.sheet.pageSize = 'a4'">A4</span>
                <span class="seg-opt" :class="{ active: activeTab.sheet.pageSize === 'custom' }" @click="activeTab.sheet.pageSize = 'custom'">Custom</span>
              </div>
              <div class="custom-dims" v-if="activeTab.sheet.pageSize === 'custom'">
                <input class="res-field" v-model.number="activeTab.sheet.customW" style="width:48px" /><span>×</span>
                <input class="res-field" v-model.number="activeTab.sheet.customH" style="width:48px" /><span>in</span>
              </div>
              <div class="seg-control" style="margin-top:8px">
                <span class="seg-opt" :class="{ active: activeTab.sheet.orientation === 'portrait' }" @click="activeTab.sheet.orientation = 'portrait'">Vertical</span>
                <span class="seg-opt" :class="{ active: activeTab.sheet.orientation === 'landscape' }" @click="activeTab.sheet.orientation = 'landscape'">Horizontal</span>
              </div>
              <div class="swatch-row">
                <span class="color-swatch" v-for="c in ['#1b1b1c','#0a0a0b','#8f8c89','#f0eeec']" :key="c" :style="{ background: c }" :class="{ active: activeTab.sheet.bg === c }" @click="activeTab.sheet.bg = c"></span>
                <input class="res-field" v-model="activeTab.sheet.bg" style="width:70px;font-family:'Geist Mono',ui-monospace,monospace" />
              </div>
            </div>
            <div class="ctrl-section">
              <div class="fp-section-label">Grid <span style="float:right;font-family:'Geist Mono',ui-monospace,monospace;color:var(--text-muted)">{{ sheetGrid.cols }} × {{ sheetGrid.rows }}</span></div>
              <div class="size-slider-group">
                <svg width="10" height="10" viewBox="0 0 12 12" fill="#6e6b68" @click="activeTab.sheet.thumbSize = 60"><rect x="0" y="0" width="5" height="5"/><rect x="7" y="0" width="5" height="5"/><rect x="0" y="7" width="5" height="5"/><rect x="7" y="7" width="5" height="5"/></svg>
                <div class="size-slider" @mousedown="onSheetSliderPointerDown">
                  <div class="fill" :style="{ width: (((activeTab.sheet.thumbSize - 60) / 160) * 100) + '%' }"></div>
                  <div class="knob" :style="{ left: (((activeTab.sheet.thumbSize - 60) / 160) * 100) + '%' }"></div>
                </div>
                <svg width="14" height="14" viewBox="0 0 14 14" fill="#6e6b68" @click="activeTab.sheet.thumbSize = 220"><rect x="0" y="0" width="14" height="14"/></svg>
              </div>
              <div class="ctrl-geometry">cell {{ sheetGrid.cellW.toFixed(2) }} × {{ sheetGrid.cellH.toFixed(2) }} in · spacing auto</div>
            </div>
            <div class="ctrl-section">
              <div class="fp-section-label">Caption</div>
              <div class="fp-check-row compact" @click="activeTab.sheet.captionOn = !activeTab.sheet.captionOn">
                <span class="checkbox" :class="{ checked: activeTab.sheet.captionOn }">✓</span>Filename under thumbnail
              </div>
              <div class="ctrl-row">
                <span style="width:62px;flex:none">Text size</span>
                <input type="range" min="6" max="14" v-model.number="activeTab.sheet.captionSize" style="flex:1" />
                <span style="font-family:'Geist Mono',ui-monospace,monospace">{{ activeTab.sheet.captionSize }} pt</span>
              </div>
              <div class="ctrl-row">
                <span style="width:62px;flex:none">Type</span>
                <select v-model="activeTab.sheet.captionFace" style="background:#232325;color:#e6e4e2;border:none;border-radius:4px;flex:1;font:inherit">
                  <option value="fira">Fira Mono</option>
                  <option value="mono">Geist Mono</option>
                </select>
                <span class="color-swatch" :style="{ background: activeTab.sheet.captionColor }"></span>
              </div>
            </div>
            <div class="ctrl-section">
              <div class="fp-section-label">Export</div>
              <div class="export-field">
                <input v-model="activeTab.sheet.filenameStem" :placeholder="sheetFilenameStem" />
                <span class="ext">.pdf</span>
              </div>
              <div class="export-facts">{{ shortenPath(state.folderFilter || activeTab.rootDir) }} · {{ sheetPages.length }} page{{ sheetPages.length === 1 ? '' : 's' }} · 300 ppi</div>
              <div class="btn-accent-block" :class="{ disabled: state.sheetExport.active }" @click="!state.sheetExport.active && exportContactSheet()">
                {{ state.sheetExport.active ? sheetExportLabel : 'Export to PDF' }}
              </div>
              <div class="export-progress" v-if="state.sheetExport.active">
                <div class="export-progress-bar" :style="{ width: sheetExportPct + '%' }"></div>
              </div>
            </div>
          </div>
        </div>

        <div class="sheet-filmstrip">
          <div class="sf-head">
            <span>{{ basename(state.folderFilter || activeTab.rootDir) }}</span>
            <span>{{ sheetSourceFiles.length }} files · {{ activeTab.sheet.selected.length }} selected</span>
            <span class="push"><span class="sf-action" @click="selectAllSheetSource">Select all</span><span class="sf-action" @click="clearSheetSelection">Clear</span></span>
          </div>
          <div class="sf-row" @scroll="onSheetStripScroll">
            <div class="sf-track" :style="sheetStrip.style">
              <div class="sf-cell" v-for="f in sheetStrip.files" :key="f.path" :class="{ selected: sheetSelectedSet.has(f.path) }" @click="toggleSheetSelect($event, f.path)">
                <div class="sf-thumb"><img :src="gridThumbSrc(f.path)" /></div>
                <div class="sf-name">{{ f.name }}</div>
              </div>
            </div>
          </div>
        </div>

        <div class="statusbar">
          <span>contact sheet · {{ sheetSourceFiles.length }} images · page {{ activeTab.sheet.page }} of {{ sheetPages.length }}</span>
          <span class="live"><span class="live-dot"></span>⌘⇧C browse</span>
        </div>
      </template>

      <mass-rename-dialog v-if="state.renameDialogOpen" :files="state.selection.map(p => state.files.get(p)).filter(Boolean)"
                           :folder-label="shortenPath(activeTab.rootDir)"
                           @close="state.renameDialogOpen = false"
                           @rename="commitMassRename"></mass-rename-dialog>

      <cleanup-dialog v-if="state.cleanupDialogOpen" :files="state.selection.map(p => state.files.get(p)).filter(Boolean)"
                      :group-label="activeGroupId ? ('group “' + groupById.get(activeGroupId).name + '” · ' + state.selection.length + ' files') : (state.selection.length + ' files')"
                      @close="state.cleanupDialogOpen = false"
                      @strip="stripMetadataForSelection"></cleanup-dialog>

      <shortcuts-sheet v-if="state.shortcutsHeld"></shortcuts-sheet>

      <folder-context-menu v-if="state.folderContextMenu.open" :x="state.folderContextMenu.x" :y="state.folderContextMenu.y"
                            :is-root="state.folderContextMenu.targetPath === activeTab.rootDir"
                            @action="handleFolderContextAction"></folder-context-menu>

      <rename-dialog v-if="state.folderRenameDialog.open" title="Rename folder" :value="basename(state.folderRenameDialog.path)"
                     @close="state.folderRenameDialog.open = false" @rename="commitFolderRename"></rename-dialog>

      <rename-dialog v-if="state.fileRenameDialog.open" title="Rename file" :value="stripExt(state.fileRenameDialog.path)"
                     @close="state.fileRenameDialog.open = false" @rename="commitFileRename"></rename-dialog>

      <confirm-dialog v-if="state.fileDeleteDialog.open" title="Delete file"
                      :message="state.fileDeleteDialog.paths.length === 1 ? 'Move “' + basename(state.fileDeleteDialog.paths[0]) + '” to the Trash?' : 'Move ' + state.fileDeleteDialog.paths.length + ' files to the Trash?'"
                      confirm-label="Move to Trash"
                      @close="state.fileDeleteDialog.open = false" @confirm="commitFileDelete"></confirm-dialog>

      <confirm-dialog v-if="state.openEditorDialog.open" title="Open in Editor"
                      :message="'Open ' + state.openEditorDialog.paths.length + ' files in the editor?'" confirm-label="Open" confirm-class="accent"
                      @close="state.openEditorDialog.open = false" @confirm="commitOpenInEditor"></confirm-dialog>

      <confirm-dialog v-if="state.folderDeleteDialog.open" title="Delete folder"
                      :message="'Move “' + basename(state.folderDeleteDialog.path) + '” and everything inside it to the Trash?'"
                      confirm-label="Move to Trash"
                      @close="state.folderDeleteDialog.open = false" @confirm="commitFolderDelete"></confirm-dialog>

      <confirm-dialog v-if="state.noteClearDialog.open" title="Clear notes"
                      message="Delete this note? It is also removed from every copy of this image, and can’t be undone."
                      confirm-label="Clear notes"
                      @close="state.noteClearDialog.open = false" @confirm="commitNoteClear"></confirm-dialog>

      <conflict-dialog v-if="state.conflictPrompt.open" :name="state.conflictPrompt.name" :dest-name="state.conflictPrompt.destName"
                       :remaining="state.conflictPrompt.remaining" :mode="state.conflictPrompt.mode"
                       @choose="answerConflict" @cancel="answerConflict(null)"></conflict-dialog>

      <toast :message="state.toastMessage" :kind="state.toastKind"></toast>
    </div>`,
  };

  const app = createApp(App);
  app.component('tree-node', TreeNode);
  // Focus + select on mount. The `autofocus` attribute only works on page load,
  // not for inputs Vue inserts later (inline rename). Retried next frame so a
  // context-menu click finishing doesn't steal focus back.
  // Darkens a note dot that sits on a bright part of its picture. Blend modes
  // can't: multiplying gold onto white gives the same gold. Samples only the
  // patch under the dot, and again only when the picture or its rotation changes.
  const dotCanvas = document.createElement('canvas');
  dotCanvas.width = dotCanvas.height = 4;
  const dotContext = dotCanvas.getContext('2d', { willReadFrequently: true });
  function shadeNoteDot(el) {
    const img = el.parentElement.querySelector('img');
    if (!img || !img.complete || !img.naturalWidth || !img.offsetWidth) return;
    const turn = el.dotTurn;
    const key = img.currentSrc + '|' + turn;
    if (el.dotKey === key) return;
    el.dotKey = key;
    // The dot's 7px box, 4px in from the corner, in the picture's own pixels.
    const scale = img.naturalWidth / img.offsetWidth;
    const near = 4 * scale, size = 7 * scale;
    const farX = img.naturalWidth - near - size, farY = img.naturalHeight - near - size;
    // Which corner of the unrotated picture is shown at the upper right.
    const [x, y] = { 0: [farX, near], 90: [near, near], 180: [near, farY], 270: [farX, farY] }[turn];
    let bright = false;
    try {
      dotContext.clearRect(0, 0, 4, 4);
      dotContext.drawImage(img, x, y, size, size, 0, 0, 4, 4);
      const { data } = dotContext.getImageData(0, 0, 4, 4);
      let sum = 0;
      for (let i = 0; i < data.length; i += 4) sum += 0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2];
      bright = sum / 16 > 140;
    } catch { /* unreadable picture: the dot stays gold */ }
    el.classList.toggle('on-bright', bright);
  }
  app.directive('dot-shade', {
    mounted(el, { value }) {
      el.dotTurn = value || 0;
      el.dotImg = el.parentElement.querySelector('img');
      el.dotLoad = () => shadeNoteDot(el);
      el.dotImg?.addEventListener('load', el.dotLoad);
      shadeNoteDot(el);
    },
    updated(el, { value }) { el.dotTurn = value || 0; shadeNoteDot(el); },
    unmounted(el) { el.dotImg?.removeEventListener('load', el.dotLoad); },
  });

  app.directive('focus', {
    mounted(el) {
      const go = () => { el.focus(); el.select(); };
      go();
      requestAnimationFrame(go);
    },
  });
  app.mount('#app');
})();
