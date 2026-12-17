import { escapeHTML as escape, icon as svg, parseObjectJSON } from "../markup.js";

/*
 * <objy-data-explorer> — dependency-free, reusable data browser.
 *
 * explorer.databases = [{ id, name, collections: [{ id, name, objects: [{ _id, ...data }] }] }];
 * explorer.viewState restores expansion and selection between mounts.
 * Events: create-database, create-collection { databaseId },
 * create-objects { databaseId, collectionId }, collection-select { databaseId, collectionId },
 * object-select { databaseId, collectionId, object }, manage-collection { databaseId, collectionId },
 * save-object / delete-object { databaseId, collectionId, objectId, object, original, respondWith }.
 * run-query { databaseId, collectionId, query, respondWith } executes a native JSON query.
 * delete-scope { databaseId, collectionId? } requests confirmed deletion by the host.
 * attach-file / open-file { databaseId, collectionId, objectId, original }.
 * The host handles writes and supplies refreshed data. Only unsaved editor drafts live here.
 * Colors inherit the host's CSS custom properties; defaults work standalone.
 */
const keyFor = (...parts) => JSON.stringify(parts);
const objectLabel = (object) => String(object._id ?? object.id ?? "No ID");
const previews = new WeakMap();
const format = (object) => JSON.stringify(object, null, 2);
const preview = (object) => {
  if (!previews.has(object)) {
    // Bound work even when one field contains a very large string or nested array.
    const sample = (value, depth = 0) => {
      if (typeof value === "string") return value.slice(0, 180);
      if (!value || typeof value !== "object") return value;
      if (depth === 2) return Array.isArray(value) ? ["…"] : { "…": "…" };
      if (Array.isArray(value)) return value.slice(0, 4).map((v) => sample(v, depth + 1));
      return Object.fromEntries(Object.keys(value).slice(0, 8).map((k) => [k, sample(value[k], depth + 1)]));
    };
    const keys = Object.keys(object).filter((key) => key !== "_id").slice(0, 8);
    previews.set(object, JSON.stringify(Object.fromEntries(keys.map((key) => [key, sample(object[key])]))).slice(0, 180));
  }
  return previews.get(object);
};
const ROW_HEIGHT = 52, OVERSCAN = 6;
const styles = `
  :host { display:block; min-width:0; container-type:inline-size; font-family:inherit; color:var(--ink,#d7dfd9); color-scheme:dark; }
  * { box-sizing:border-box; }
  button { font:inherit; color:inherit; cursor:pointer; border:0; background:none; }
  button:disabled { cursor:default; opacity:.55; }
  .icon-button:disabled:hover { background:none; }
  .collection-title { display:flex; flex:1; align-items:center; gap:8px; min-width:0; }
  .meta-button { display:inline-flex; align-items:center; justify-content:center; gap:4px; flex-shrink:0; height:24px; padding:0 8px; border-radius:999px; background:var(--surface-hover,#353a3c); color:var(--secondary,#bdc7c0); font-size:11px; font-weight:600; line-height:1; }
  .meta-button svg { width:12px; height:12px; }
  .meta-button:not(:disabled):hover { background:var(--wash,#33483c); color:var(--ink,#d7dfd9); }
  .objects-header,.objects-footer { flex-shrink:0; }
  .objects-pane { container:objects / inline-size; }
  .objects-header h2,.objects-header .count { min-width:0; }
  .objects-header .count { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  .objects-pane .count,.objects-pane .icon-button { margin-left:0; }
  .objects-pane .count { padding-left:0; }
  ::selection { background:var(--selection,#394e40); color:var(--ink,#d7dfd9); }
  button:focus-visible { outline:2px solid var(--accent,#a1beac); outline-offset:-2px; }
  svg { width:15px; height:15px; flex-shrink:0; }
  .explorer { overflow:hidden; background:var(--canvas,#222426); }
  .panes { display:grid; grid-template-columns:minmax(160px,23%) minmax(0,1fr); height:444px; }
  :host([fill]) { display:flex; flex-direction:column; min-height:0; }
  :host([fill]) .explorer { display:flex; flex-direction:column; flex:1; min-height:0; }
  :host([fill]) .panes { flex:1; min-height:0; height:auto; }
  .workspace { display:flex; flex-direction:column; min-width:0; min-height:0; }
  .results-panes { display:grid; grid-template-columns:minmax(150px,31.17%) minmax(0,1fr); flex:1; min-height:0; }
  .query-panel { border-bottom:1px solid var(--line,#3d4446); background:var(--surface,#2a2d2f); flex-shrink:0; }
  .query-bar { display:flex; align-items:center; gap:7px; padding:7px 10px; margin:0; }
  .query-input { flex:1; width:100%; min-width:0; min-height:32px; max-height:112px; resize:none; border:1px solid var(--control-border,#7c8984); border-radius:5px; padding:5px 7px; background:var(--canvas,#222426); color:var(--ink,#d7dfd9); font:13px/20px ui-monospace,SFMono-Regular,Menlo,monospace; scrollbar-width:thin; }
  .query-input::placeholder { color:var(--muted,#adb8b0); opacity:1; }
  .query-input:focus { outline:2px solid var(--accent,#a1beac); outline-offset:2px; }
  .query-bar [data-run-query]:not(:disabled) { background:var(--accent,#a1beac); color:var(--accent-ink,#17281d); }
  .query-bar [data-run-query]:not(:disabled):hover { background:var(--accent-hover,#b1cdbb); }
  .query-message { padding:0 17px 8px; color:var(--muted,#adb8b0); font-size:12px; line-height:1.5; overflow-wrap:anywhere; }
  .query-message:empty { display:none; }.query-message.error { color:var(--danger,#f0aaa5); }
  .pane { display:flex; flex-direction:column; min-width:0; min-height:0; overflow:hidden; }
  .tree-pane { background:var(--surface,#2a2d2f); }
  .tree-pane,.objects-pane { border-right:1px solid var(--line,#3d4446); }
  .pane-head { height:44px; flex-shrink:0; padding:0 12px; display:flex; align-items:center; gap:8px; border-bottom:1px solid var(--line,#3d4446); }
  h2 { font-size:13px; font-weight:500; margin:0; color:var(--secondary,#bdc7c0); overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  .pane-head .icon-button { margin-left:auto; }
  .tree,.object-list { flex:1; min-height:0; padding:8px 6px; overflow:auto; scrollbar-width:thin; scrollbar-color:var(--scrollbar,#6e7c73) transparent; }
  .node-row { display:flex; align-items:center; }
  .node { min-width:0; width:100%; display:flex; align-items:center; gap:7px; padding:0 7px; height:34px; border-radius:5px; text-align:left; white-space:nowrap; font-size:14px; color:var(--secondary,#bdc7c0); }
  .collection { padding-left:49px; }
  .node:hover,.object-row:hover,.icon-button:hover { background:var(--surface-hover,#353a3c); }
  .node[aria-selected="true"],.object-row[aria-selected="true"] { background:var(--wash,#33483c); color:var(--ink,#d7dfd9); box-shadow:inset 3px 0 0 var(--accent,#a1beac); }
  .node-icon { display:flex; color:var(--muted,#adb8b0); }
  [aria-selected="true"] .node-icon { color:var(--accent,#a1beac); }
  .chevron { width:11px; height:11px; flex-shrink:0; display:flex; align-items:center; justify-content:center; color:var(--muted,#adb8b0); }
  .chevron svg { width:11px; height:11px; transition:transform .12s; }
  .node[aria-expanded="true"] .chevron svg { transform:rotate(90deg); }
  .label { min-width:0; overflow:hidden; text-overflow:ellipsis; }
  .count { margin-left:auto; color:var(--muted,#adb8b0); font-size:12px; padding-left:5px; }
  .tree-note,.empty-list { padding:14px 10px; font-size:13px; line-height:1.5; color:var(--muted,#adb8b0); }
  .tree-note { padding:7px 10px 10px 26px; }
  .icon-button { width:28px; height:28px; display:grid; place-items:center; border-radius:5px; color:var(--muted,#adb8b0); flex-shrink:0; padding:0; }
  .scope-delete:hover,.scope-delete:focus-visible { color:var(--danger,#f0aaa5); }
  .node-row .icon-button { width:24px; height:28px; }
  .scope-delete { opacity:0; }
  .node-row:hover .scope-delete,.node-row:focus-within .scope-delete { opacity:1; }
  @media(hover:none) { .scope-delete { opacity:1; } }
  .object-row { height:52px; width:100%; display:flex; gap:9px; align-items:center; padding:8px 9px; text-align:left; border-radius:5px; color:var(--secondary,#bdc7c0); }
  .object-text { display:flex; flex:1; flex-direction:column; gap:4px; min-width:0; }
  .object-label { font-size:14px; line-height:18px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  .object-preview { font:12px/14px ui-monospace,SFMono-Regular,Menlo,monospace; color:var(--muted,#adb8b0); overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  .viewer { background:var(--surface,#2a2d2f); }
  .json { display:block; width:100%; min-height:0; flex:1; resize:none; border:0; border-radius:0; background:transparent; overflow:auto; padding:16px 18px 20px; margin:0; font:13px/1.7 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace; color:var(--ink,#d7dfd9); tab-size:2; scrollbar-width:thin; scrollbar-color:var(--scrollbar,#6e7c73) transparent; }
  .json:focus-visible { outline:2px solid var(--accent,#a1beac); outline-offset:-3px; }
  .editor-actions { display:flex; gap:6px; align-items:center; padding:10px 12px; border-top:1px solid var(--line,#3d4446); }
  .editor-actions button { border-radius:5px; padding:6px 9px; font-size:14px; }
  .save { background:var(--accent,#a1beac); color:var(--accent-ink,#17281d); }
  .save:not(:disabled):hover { background:var(--accent-hover,#b1cdbb); }
  .save:focus-visible,.query-bar [data-run-query]:focus-visible { outline-color:var(--accent-ink,#17281d); outline-offset:-3px; }
  .undo:hover,.delete:hover { background:var(--surface-hover,#353a3c); }
  .delete { margin-left:auto; color:var(--danger,#f0aaa5); }
  .editor-status { padding:0 14px 10px; font-size:12px; line-height:1.5; color:var(--muted,#adb8b0); overflow-wrap:anywhere; }
  .editor-status:empty { display:none; }.editor-status.error { color:var(--danger,#f0aaa5); }
  .attachment-bar { display:flex; align-items:center; gap:7px; min-height:37px; padding:5px 12px; border-top:1px solid var(--line,#3d4446); color:var(--muted,#adb8b0); font-size:12px; }
  .attachment-bar span { flex:1; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  .attachment-bar button { flex-shrink:0; font-size:12px; padding:5px; border-radius:4px; }
  .attachment-bar button:hover { background:var(--surface-hover,#353a3c); }
  .dirty-dot { width:5px; height:5px; border-radius:50%; background:var(--accent,#a1beac); flex-shrink:0; }
  [hidden] { display:none!important; }
  .empty-view { display:flex; flex:1; align-items:center; justify-content:center; color:var(--muted,#adb8b0); font-size:13px; }
  .load-state { font-size:12px; line-height:1.5; padding:8px 12px; color:var(--muted,#adb8b0); overflow-wrap:anywhere; }
  .load-state button { padding:5px; color:var(--accent,#a1beac); display:block; }
  .sr-only { position:absolute; width:1px; height:1px; padding:0; margin:-1px; overflow:hidden; clip:rect(0,0,0,0); white-space:nowrap; border:0; }
  @container(max-width:620px) { .panes { grid-template-columns:minmax(0,1fr) minmax(0,1fr); grid-template-rows:auto 190px 280px; height:auto; }.workspace,.results-panes { display:contents; }.query-panel { grid-column:1/-1; grid-row:1; }.tree-pane { grid-column:1; grid-row:2; }.collection .count { display:none; }.objects-pane { grid-column:2; grid-row:2; border-right:0; }.viewer { grid-column:1/-1; grid-row:3; border-top:1px solid var(--line,#3d4446); } }
  @container(max-width:620px) { :host([fill]) .panes { grid-template-rows:auto minmax(0,2fr) minmax(0,3fr); } }
  @container objects (max-width:300px) {
    .objects-header .pane-head { display:grid; grid-template-columns:minmax(0,1fr) 28px; grid-template-rows:24px 28px; height:auto; gap:4px 6px; padding:6px 8px; }
    .objects-header .collection-title { grid-column:1/-1; }
    .objects-header h2 { flex:1; }
    .objects-header .icon-button { grid-column:2; grid-row:2; }
  }
  @media(prefers-reduced-motion:reduce) { * { transition:none!important; } }
`;

class DataExplorer extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: "open" });
    this._databases = [];
    this._nodes = new Map();
    this._objectKeys = [];
    this._markup = new Map();
    this._treeDirty = true;
    this._expanded = new Set();
    this._collection =
      this._selected =
      this._focused =
      this._objectFocus =
        null;
    this._initialized = false;
    this._drafts = new Map();
    this._draftSources = new WeakMap();
    this._queries = new Map();
    this._busy = false;
    this.shadowRoot.addEventListener("click", (event) =>
      this._onClick(event),
    );
    this.shadowRoot.addEventListener("input", (event) => {
      if (event.target.matches(".query-input")) {
        const state = this._queryState();
        if (state) {
          state.text = event.target.value;
          state.error = "";
          this._updateQuery();
        }
        return;
      }
      if (!event.target.matches(".json")) return;
      const draft = this._draft(this._nodes.get(this._selected));
      draft.text = event.target.value;
      draft.error = "";
      draft.message = "";
      draft.confirmDelete = false;
      this._updateEditor();
    });
    this.shadowRoot.addEventListener("submit", (event) => {
      if (event.target.matches(".query-bar")) {
        event.preventDefault();
        this._runQuery();
      }
    });
    this.shadowRoot.addEventListener("keydown", (event) =>
      this._onKeyDown(event),
    );
    this.shadowRoot.addEventListener("focusin", (event) => {
      const button = event.target.closest("[data-node],[data-object]");
      if (button)
        this._focus(button.dataset.node || button.dataset.object, false);
    });
  }
  connectedCallback() {
    this._render();
    this._resize ||= new ResizeObserver(() => this._renderRows());
    this._resize.observe(this.shadowRoot.querySelector(".object-list"));
  }
  disconnectedCallback() { this._resize?.disconnect(); }
  set databases(value) {
    this._databases = Array.isArray(value) ? value : [];
    this._nodes = new Map();
    this._databases.forEach((database) => {
      const dbKey = keyFor("database", database.id);
      const dbNode = {
        key: dbKey,
        id: database.id,
        name: String(database.name ?? database.id),
        loaded: database.collectionsLoaded !== false,
        loading: database.loading,
        error: database.error,
        type: "database",
        children: [],
        parent: null,
      };
      this._nodes.set(dbKey, dbNode);
      (database.collections || []).forEach((collection) => {
        const colKey = keyFor("collection", database.id, collection.id);
        const colNode = {
          key: colKey,
          id: collection.id,
          name: String(collection.name ?? collection.id),
          type: "collection",
          children: [],
          parent: dbKey,
          databaseId: database.id,
          loaded: collection.loaded !== false,
          loading: collection.loading,
          error: collection.error,
          hasMore: collection.hasMore,
          objects: collection.objects || [],
          query: collection.query || null,
          readOnly: collection.readOnly,
          directQuery: collection.directQuery,
          resultCount: Object.hasOwn(collection, "resultCount") ? collection.resultCount : collection.count,
          count:
            Object.hasOwn(collection, "count") ? collection.count :
            (collection.loaded === false
              ? null
              : (collection.objects || []).length),
        };
        dbNode.children.push(colKey);
        this._nodes.set(colKey, colNode);

      });
    });
    this._indexObjects();
    this._treeDirty = true;
    this._expanded = new Set(
      [...this._expanded].filter(
        (key) => this._nodes.get(key)?.type === "database",
      ),
    );
    if (!this._nodes.has(this._collection)) this._collection = null;
    if (
      !this._collection ||
      this._nodes.get(this._selected)?.parent !== this._collection
    )
      this._selected = null;
    if (!this._nodes.has(this._focused)) this._focused = null;
    for (const key of this._queries.keys())
      if (!this._nodes.has(key)) this._queries.delete(key);
    for (const key of this._drafts.keys()) {
      const [, database, collection] = JSON.parse(key);
      if (!this._nodes.has(keyFor("collection", database, collection))) this._drafts.delete(key);
    }
    if (!this._initialized && this._databases.length) {
      const key = keyFor("database", this._databases[0].id);
      this._expanded.add(key);
      this._focused = key;
      this._initialized = true;
    }
    this._render();
    for (const key of this._expanded) this._loadDatabase(this._nodes.get(key));
  }
  _indexObjects() {
    for (const key of this._objectKeys) this._nodes.delete(key);
    this._objectKeys = [];
    const collection = this._nodes.get(this._collection);
    if (!collection) return;
    collection.children = [];
    collection.objects.forEach((object, index) => {
      const result = collection.readOnly || (object._id == null && object.id == null);
      const key = result ? keyFor("result", collection.databaseId, collection.id, collection.query, index)
        : keyFor("object", collection.databaseId, collection.id, object._id ?? object.id);
      collection.children.push(key);
      this._objectKeys.push(key);
      this._nodes.set(key, { key, name: result ? `Result ${index + 1}` : objectLabel(object),
        type: "object", readOnly: result, parent: collection.key, object,
        databaseId: collection.databaseId, collectionId: collection.id });
    });
  }
  _loadDatabase(node) {
    if (node && !node.loaded && !node.loading && !node.error)
      queueMicrotask(() => {
        if (this._nodes.get(node.key) === node && this._expanded.has(node.key))
          this._emit("database-expand", { databaseId: node.id });
      });
  }
  _pruneDrafts() {
    for (const [key, draft] of this._drafts)
      if (key !== this._selected && draft.text === draft.base && !draft.pending && !draft.uncertain)
        this._drafts.delete(key);
  }
  get databases() {
    return this._databases;
  }
  set busy(value) {
    this._busy = Boolean(value);
    this._updateEditor();
  }
  get busy() {
    return this._busy;
  }
  get selection() {
    const collection = this._nodes.get(this._collection);
    if (collection)
      return {
        databaseId: collection.databaseId,
        collectionId: collection.id,
      };
    const focused = this._nodes.get(this._focused);
    return focused?.type === "database"
      ? { databaseId: focused.id, collectionId: null }
      : null;
  }
  get viewState() {
    return {
      expanded: [...this._expanded],
      collection: this._collection,
      selected: this._selected,
      focused: this._focused,
      objectFocus: this._objectFocus,
      drafts: [...this._drafts]
        .filter(([, draft]) => draft.text !== draft.base || draft.uncertain)
        .map(([key, draft]) => [
          key,
          { ...draft, pending: false, confirmDelete: false },
        ]),
      queries: [...this._queries].map(([key, state]) => [
        key,
        { ...state, pending: false },
      ]),
      scrollTop: this.shadowRoot.querySelector(".tree")?.scrollTop || 0,
      objectsScrollTop:
        this.shadowRoot.querySelector(".object-list")?.scrollTop || 0,
      jsonScrollTop: this.shadowRoot.querySelector(".json")?.scrollTop || 0,
    };
  }
  set viewState(value) {
    if (!value) return;
    this._drafts = new Map(value.drafts || []);
    this._queries = new Map(value.queries || []);
    this._expanded = new Set(
      (value.expanded || []).filter(
        (key) => this._nodes.get(key)?.type === "database",
      ),
    );
    const collection = this._nodes.get(value.collection || this._nodes.get(value.selected)?.parent);
    this._collection =
      collection?.type === "collection" ? collection.key : null;
    this._indexObjects();
    const selected = this._nodes.get(value.selected);
    this._selected =
      selected?.type === "object" && selected.parent === this._collection
        ? selected.key
        : null;
    this._treeDirty = true;
    this._focused = this._nodes.has(value.focused) ? value.focused : null;
    this._objectFocus = value.objectFocus || this._selected;
    this._render();
    this.shadowRoot.querySelector(".tree").scrollTop = value.scrollTop || 0;
    this.shadowRoot.querySelector(".object-list").scrollTop =
      value.objectsScrollTop || 0;
    const json = this.shadowRoot.querySelector(".json");
    if (json) json.scrollTop = value.jsonScrollTop || 0;
    this._renderRows(true);
    for (const key of this._expanded) this._loadDatabase(this._nodes.get(key));
  }
  selectDatabase(databaseId) {
    const key = keyFor("database", databaseId);
    if (!this._nodes.has(key)) return;
    this._expanded.add(key);
    this._collection = this._selected = this._objectFocus = null;
    this._focused = key;
    this._indexObjects();
    this._treeDirty = true;
    this._loadDatabase(this._nodes.get(key));
    this._render({ resetObjects: true, resetJson: true });
    this._focus(key);
  }
  selectCollection(databaseId, collectionId) {
    const node = this._nodes.get(
      keyFor("collection", databaseId, collectionId),
    );
    if (!node) return;
    const changed = this._collection !== node.key;
    if (changed) this._selected = this._objectFocus = null;
    this._collection = node.key;
    this._indexObjects();
    this._pruneDrafts();
    this._treeDirty = true;
    this._expanded.add(node.parent);
    this._focused = node.key;
    this._render({ resetObjects: changed, resetJson: changed });
    this._focus(node.key);
    this._emit("collection-select", { databaseId, collectionId });
  }
  _emit(name, detail = {}) {
    this.dispatchEvent(
      new CustomEvent(name, { bubbles: true, composed: true, detail }),
    );
  }
  async _request(name, detail, kind) {
    let work;
    this._emit(name, {
      ...detail,
      respondWith(promise) {
        if (work) throw new Error(`A ${kind} handler is already registered.`);
        work = Promise.resolve(promise);
      },
    });
    if (!work) throw new Error(`No ${kind} handler is connected.`);
    return work;
  }
  _queryState() {
    const collection = this._nodes.get(this._collection);
    if (!collection) return null;
    if (!this._queries.has(collection.key))
      this._queries.set(collection.key, {
        text: collection.query ? JSON.stringify(collection.query) : "",
        pending: false,
        error: "",
      });
    return this._queries.get(collection.key);
  }
  _updateQuery() {
    const collection = this._nodes.get(this._collection),
      state = this._queryState();
    const input = this.shadowRoot.querySelector(".query-input");
    if (!input) return;
    const locked =
      !collection || this._busy || state?.pending || collection.loading;
    input.disabled = !collection;
    input.readOnly = Boolean(locked);
    input.style.height = "28px";
    input.style.height = `${Math.min(112, Math.max(28, input.scrollHeight))}px`;
    this.shadowRoot.querySelector("[data-run-query]").disabled =
      Boolean(locked);
    this.shadowRoot.querySelector("[data-build-query]").disabled = Boolean(locked);
    const clear = this.shadowRoot.querySelector("[data-clear-query]");
    clear.hidden = !state?.text && !collection?.query;
    clear.disabled = Boolean(locked);
    let changed = false;
    if (state) {
      try {
        changed =
          JSON.stringify(JSON.parse(state.text.trim() || "{}")) !==
          JSON.stringify(collection.query || {});
      } catch {
        changed = true;
      }
    }
    const status = this.shadowRoot.querySelector(".query-message");
    status.textContent =
      state?.error ||
      (state?.pending
        ? "Running…"
        : changed
          ? "Not run · results below are from the previous query"
          : collection?.directQuery
            ? "Returned rows · pagination follows your query"
            : "");
    status.classList.toggle("error", Boolean(state?.error));
  }
  async _runQuery(clear = false) {
    const collection = this._nodes.get(this._collection),
      state = this._queryState();
    if (
      !collection ||
      !state ||
      state.pending ||
      this._busy ||
      collection.loading
    )
      return;
    if (clear) state.text = "";
    let query;
    try {
      query = parseObjectJSON(state.text.trim() || "{}",
        "Enter valid JSON. Results have not changed.", "Enter a JSON query object.");
    } catch (error) {
      state.error = error.message;
      this._updateQuery();
      return;
    }
    state.pending = true;
    state.error = "";
    this._render();
    try {
      await this._request("run-query", {
        databaseId: collection.databaseId,
        collectionId: collection.id,
        query,
      }, "query");
    } catch (error) {
      state.error = `${error.message} Previous results were kept.`;
    } finally {
      state.pending = false;
      this._updateQuery();
    }
  }
  _draft(node) {
    if (!node) return null;
    let draft = this._drafts.get(node.key);
    if (draft && this._draftSources.get(draft) === node.object) return draft;
    const base = format(node.object);
    if (
      !draft ||
      (draft.text === draft.base &&
        !draft.pending &&
        !draft.uncertain &&
        base !== draft.base)
    ) {
      draft = {
        base,
        text: base,
        pending: false,
        uncertain: false,
        error: "",
        message: "",
        confirmDelete: false,
      };
      this._drafts.set(node.key, draft);
    }
    this._draftSources.set(draft, node.object);
    return draft;
  }
  _updateEditor() {
    this._updateQuery();
    for (const button of this.shadowRoot.querySelectorAll(
      "[data-add-database],[data-add-collection],[data-delete-scope]",
    ))
      button.disabled = this._busy;
    for (const button of this.shadowRoot.querySelectorAll(
      "[data-add-objects],[data-manage-collection]",
    ))
      button.disabled = this._busy || !this._collection;
    const node = this._nodes.get(this._selected),
      draft = this._draft(node);
    if (!draft) return;
    const root = this.shadowRoot,
      locked = this._busy || draft.pending,
      dirty = draft.text !== draft.base;
    const editor = root.querySelector(".json");
    if (!editor) return;
    editor.readOnly = Boolean(locked || node.readOnly);
    root.querySelector(".editor-actions").hidden = Boolean(node.readOnly);
    root.querySelector(".attachment-bar").hidden = Boolean(node.readOnly);
    const attach = root.querySelector("[data-attach-file]");
    attach.disabled = Boolean(locked || dirty || draft.uncertain || node.readOnly);
    attach.title = dirty || draft.uncertain ? "Save or undo JSON changes before attaching a file" : attach.textContent;
    const open = root.querySelector("[data-open-file]");
    if (open) open.disabled = Boolean(locked || node.readOnly);
    root.querySelector("[data-save]").disabled =
      locked || !dirty || draft.uncertain;
    root.querySelector("[data-save]").textContent =
      draft.pending && draft.action === "save-object" ? "Saving…" : "Save";
    root.querySelector("[data-undo]").disabled =
      locked || (!dirty && !draft.uncertain && !draft.confirmDelete);
    root.querySelector("[data-undo]").textContent = draft.confirmDelete
      ? "Cancel"
      : "Undo";
    const remove = root.querySelector("[data-delete]");
    remove.disabled = locked || draft.uncertain;
    remove.textContent =
      draft.pending && draft.action === "delete-object"
        ? "Deleting…"
        : draft.confirmDelete
          ? "Confirm delete"
          : "Delete";
    remove.setAttribute(
      "aria-label",
      draft.confirmDelete ? "Confirm delete object" : "Delete object",
    );
    root.querySelector(".dirty-dot").hidden = !dirty;
    const status = root.querySelector(".editor-status");
    status.textContent = node.readOnly
      ? "Query result · read only"
      : draft.error ||
        (draft.confirmDelete
          ? "Delete this object from the server?"
          : draft.message || (dirty ? "Unsaved changes" : ""));
    status.classList.toggle(
      "error",
      Boolean(draft.error || draft.confirmDelete),
    );
  }
  async _write(name, node) {
    const draft = this._draft(node);
    if (
      !draft ||
      node.readOnly ||
      this._busy ||
      draft.pending ||
      draft.uncertain
    )
      return;
    if (name === "save-object" && draft.text === draft.base) return;
    let object;
    if (name === "save-object") {
      try {
        object = parseObjectJSON(draft.text, "Enter valid JSON before saving.");
        if (object._id !== node.object._id)
          throw new Error("_id cannot be changed or removed.");
        if (
          node.object._id == null &&
          (node.object.id == null || object.id !== node.object.id)
        )
          throw new Error("This object needs a stable ID to save changes.");
      } catch (error) {
        draft.error = error.message;
        this._updateEditor();
        return;
      }
    }
    draft.pending = true;
    draft.action = name;
    draft.error = "";
    draft.confirmDelete = false;
    this._updateEditor();
    try {
      await this._request(name, {
        databaseId: node.databaseId,
        collectionId: node.collectionId,
        objectId: node.object._id ?? node.object.id,
        object,
        original: JSON.parse(draft.base),
      }, "database write");
      if (this._drafts.get(node.key) !== draft) return;
      this._drafts.delete(node.key);
      this._render();
      if (name === "save-object") {
        const saved = this._draft(this._nodes.get(node.key));
        if (saved) saved.message = "Saved";
      }
    } catch (error) {
      draft.error = error.message;
      draft.uncertain = Boolean(error.writeMayHaveSucceeded);
    } finally {
      draft.pending = false;
      this._updateEditor();
    }
  }
  _visibleNodes() {
    const result = [];
    for (const db of this._databases) {
        const node = this._nodes.get(keyFor("database", db.id));
        result.push(node);
        if (this._expanded.has(node.key))
          result.push(...node.children.map((key) => this._nodes.get(key)));
      }
    return result;
  }
  _nodeMarkup(node) {
    const database = node.type === "database";
    const expanded = this._expanded.has(node.key);
    const button = `<button type="button" class="node ${node.type}" role="treeitem" aria-label="${escape(node.name)}, ${node.type}" aria-level="${database ? 1 : 2}" ${database ? `aria-expanded="${expanded}"` : ""} aria-selected="${this._collection === node.key}" data-node="${escape(node.key)}" tabindex="${this._focused === node.key ? "0" : "-1"}" title="${escape(node.name)}">${database ? `<span class="chevron">${svg("chevron")}</span>` : ""}<span class="node-icon">${svg(node.type)}</span><span class="label">${escape(node.name)}</span>${database ? "" : `<span class="count" aria-hidden="true">${node.count ?? "–"}</span>`}</button>`;
    const remove = database && node.id === "_global" ? "" : `<button type="button" class="icon-button scope-delete" data-delete-scope="${escape(node.key)}" aria-label="Delete ${node.type} ${escape(database ? node.name : `${node.databaseId}/${node.name}`)}" title="Delete ${node.type}">${svg("trash")}</button>`;
    if (!database) return `<div class="node-row" role="none">${button}${remove}</div>`;
    return `<div role="none"><div class="node-row" role="none">${button}${remove}<button type="button" class="icon-button" data-add-collection="${escape(node.key)}" aria-label="Add collection to ${escape(node.name)}" title="Add collection">${svg("plus")}</button></div>${expanded ? `<div role="group" aria-label="Collections in ${escape(node.name)}">${node.loading ? '<div class="tree-note">Loading…</div>' : node.error ? `<div class="tree-note">${escape(node.error)}<button data-load-database="${escape(node.key)}">Retry</button></div>` : node.children.map((key) => this._nodeMarkup(this._nodes.get(key))).join("") || `<div class="tree-note">${node.loaded ? "No collections" : "Select to load"}</div>`}</div>` : ""}</div>`;
  }
  _setHTML(selector, markup) {
    if (this._markup.get(selector) === markup) return;
    this._markup.set(selector, markup);
    this.shadowRoot.querySelector(selector).innerHTML = markup;
  }
  _render({ resetObjects = false, resetJson = false } = {}) {
    const collection = this._nodes.get(this._collection), queryState = this._queryState();
    if (!this.shadowRoot.querySelector(".explorer")) {
      this.shadowRoot.innerHTML = `<style>${styles}</style><section class="explorer" aria-label="Data Explorer"><div class="panes">
        <div class="pane tree-pane"><header class="pane-head"><h2>Databases</h2><button type="button" class="icon-button" data-add-database aria-label="Add database" title="Add database">${svg("plus")}</button></header><div class="tree" role="tree" aria-label="Databases"></div></div>
        <div class="workspace"><div class="query-panel"><form class="query-bar" aria-label="Collection query"><textarea class="query-input" rows="1" aria-label="JSON query" placeholder="${collection ? "JSON query…  {}" : "Select a collection to query"}" title="Enter inserts a new line. Command+Enter or Ctrl+Enter runs the query." spellcheck="false" autocomplete="off" autocapitalize="off">${escape(queryState?.text || "")}</textarea><button type="button" class="icon-button" data-build-query aria-label="Query builder" title="Query builder">${svg("settings")}</button><button type="button" class="icon-button" data-clear-query aria-label="Clear query" title="Clear query">${svg("close")}</button><button type="submit" class="icon-button" data-run-query aria-label="Run query" aria-keyshortcuts="Meta+Enter Control+Enter" title="Run query (⌘/Ctrl+Enter)">${svg("run")}</button></form><div class="query-message" role="status" aria-live="polite"></div></div><div class="results-panes"><div class="pane objects-pane"><div class="objects-header"></div><div class="object-list" role="listbox" aria-label="Objects"></div><div class="objects-footer"></div></div><div class="pane viewer" role="region" aria-label="Object JSON"></div></div></div>
        </div><span class="sr-only" role="status" aria-live="polite"></span></section>`;
      this.shadowRoot.querySelector(".object-list").addEventListener("scroll", () => this._renderRows(), { passive: true });
    }
    if (this._treeDirty) {
      const visible = this._visibleNodes();
      if (!visible.some((node) => node.key === this._focused)) this._focused = visible[0]?.key || null;
      this._setHTML(".tree", this._databases.map((db) => this._nodeMarkup(this._nodes.get(keyFor("database", db.id)))).join("") || '<div class="empty-list">No databases</div>');
      this._treeDirty = false;
    }
    const input = this.shadowRoot.querySelector(".query-input");
    if (input.value !== (queryState?.text || "")) input.value = queryState?.text || "";
    input.placeholder = collection ? "JSON query…  {}" : "Select a collection to query";
    const objects = collection?.objects || [], resultCount = collection?.resultCount;
    this._setHTML(".objects-header", `<header class="pane-head"><div class="collection-title"><h2 title="${escape(collection?.name || "")}">${escape(collection?.name || "Objects")}</h2><button type="button" class="meta-button" data-manage-collection aria-label="Collection metadata" title="Collection metadata" ${collection ? "" : "disabled"}>${svg("wrench")}Meta</button></div>${collection ? `<span class="count" aria-label="${objects.length} loaded${resultCount == null ? "" : ` of ${resultCount}`} results">${resultCount ?? "–"}</span>` : ""}<button type="button" class="icon-button" data-add-objects aria-label="Add objects" title="${collection ? "Add objects" : "Select a collection to add objects"}" ${collection ? "" : "disabled"}>${svg("plus")}</button></header>`);
    this._setHTML(".objects-footer", collection?.error
      ? `<div class="load-state" role="alert">${escape(collection.error)}<button type="button" data-load-objects>Retry</button></div>`
      : collection?.loading ? '<div class="load-state" role="status">Loading…</div>'
      : collection?.hasMore ? '<div class="load-state"><button type="button" data-load-objects data-more="true">Load more</button></div>' : "");
    if (resetObjects) this.shadowRoot.querySelector(".object-list").scrollTop = 0;
    if (!collection?.children.includes(this._objectFocus)) this._objectFocus = this._selected || collection?.children[0] || null;
    this._renderRows(this._rowsSource !== objects || this._rowsCollection !== this._collection);
    this._rowsSource = objects;
    this._rowsCollection = this._collection;
    this._renderViewer(resetJson);
    this._updateEditor();
  }
  _renderRows(force = false) {
    const list = this.shadowRoot.querySelector(".object-list");
    if (!list) return;
    const collection = this._nodes.get(this._collection), keys = collection?.children || [];
    const virtual = keys.length > 200;
    const start = virtual ? Math.min(Math.max(0, keys.length - Math.ceil(list.clientHeight / ROW_HEIGHT)), Math.max(0, Math.floor((list.scrollTop - 8) / ROW_HEIGHT) - OVERSCAN)) : 0;
    const end = virtual ? Math.min(keys.length, start + Math.ceil(list.clientHeight / ROW_HEIGHT) + 2 * OVERSCAN + 1) : keys.length;
    const window = `${start}:${end}`;
    if (!force && this._rowWindow === window) return;
    this._rowWindow = window;
    list.setAttribute("aria-label", collection ? `Objects in ${collection.name}` : "Objects");
    const focused = this.shadowRoot.activeElement?.dataset.object;
    const objects = keys.slice(start, end).map((key) => this._nodes.get(key));
    list.innerHTML = keys.length
      ? `<div aria-hidden="true" style="height:${start * ROW_HEIGHT}px"></div>${objects.map((node, index) => `<button type="button" class="object-row" aria-posinset="${start + index + 1}" aria-setsize="${keys.length}" role="option" aria-selected="${this._selected === node.key}" aria-label="${escape(node.name)}" data-object="${escape(node.key)}" tabindex="${this._objectFocus === node.key ? "0" : "-1"}"><span class="node-icon">${svg("object")}</span><span class="object-text"><span class="object-label" title="${escape(node.name)}">${escape(node.name)}</span><span class="object-preview">${escape(preview(node.object))}</span></span></button>`).join("")}<div aria-hidden="true" style="height:${(keys.length - end) * ROW_HEIGHT}px"></div>`
      : `<div class="empty-list">${collection ? (collection.loading ? "Loading…" : collection.error ? "Could not load objects" : !collection.loaded ? "Select to load" : collection.query ? "No matches" : "No objects") : "Select a collection"}</div>`;
    if (focused) this._focus(focused, false);
  }
  _renderViewer(reset = false) {
    const selected = this._nodes.get(this._selected), draft = this._draft(selected);
    if (this._viewerKey === this._selected && this._viewerSource === selected?.object && this._viewerText === draft?.text) return;
    const previous = this.shadowRoot.querySelector(".json");
    const editing = previous && this.shadowRoot.activeElement === previous;
    const caret = editing ? [previous.selectionStart, previous.selectionEnd] : null;
    const scrollTop = previous?.scrollTop || 0;
    this.shadowRoot.querySelector(".viewer").innerHTML = `<header class="pane-head"><h2 title="${escape(selected?.name || "")}">${escape(selected?.name || "JSON")}</h2>${selected ? '<span class="dirty-dot" aria-label="Unsaved changes" hidden></span>' : ""}${selected ? `<button type="button" class="icon-button" data-copy aria-label="Copy object JSON" title="Copy JSON">${svg("copy")}</button>` : ""}</header>${selected ? `<textarea class="json" aria-label="JSON for ${escape(selected.name)}" spellcheck="false" autocapitalize="off" autocomplete="off" wrap="off">${escape(draft.text)}</textarea><div class="attachment-bar">${svg("attachment")}<span title="${escape(selected.object._file?.mimeType || "")}">${escape(selected.object._file ? selected.object.name || selected.object._file.mimeType || "Attachment" : "No attachment")}</span>${selected.object._file ? `<button type="button" class="icon-button" data-open-file aria-label="Open attachment" title="Open attachment in new tab">${svg("open")}</button>` : ""}<button type="button" data-attach-file>${selected.object._file ? "Replace file" : "Attach file"}</button></div><footer class="editor-actions"><button type="button" class="save" data-save>Save</button><button type="button" class="undo" data-undo>Undo</button><button type="button" class="delete" data-delete aria-label="Delete object">Delete</button></footer><div class="editor-status" role="status" aria-live="polite"></div>` : '<div class="empty-view">Select an object</div>'}`;
    this._viewerKey = this._selected;
    this._viewerSource = selected?.object;
    this._viewerText = draft?.text;
    const json = this.shadowRoot.querySelector(".json");
    if (json && !reset) {
      json.scrollTop = scrollTop;
      if (editing) { json.focus({ preventScroll: true }); json.setSelectionRange(...caret); }
    }
  }
  _focus(key, moveFocus = true) {
    const object = this._nodes.get(key)?.type === "object";
    if (object) {
      this._objectFocus = key;
      if (moveFocus) {
        const list = this.shadowRoot.querySelector(".object-list");
        const index = this._nodes.get(this._collection).children.indexOf(key);
        const top = index * ROW_HEIGHT + 8;
        if (top < list.scrollTop) list.scrollTop = top;
        else if (top + ROW_HEIGHT > list.scrollTop + list.clientHeight) list.scrollTop = top + ROW_HEIGHT - list.clientHeight;
        this._renderRows();
      }
    } else this._focused = key;
    for (const button of this.shadowRoot.querySelectorAll(
      object ? "[data-object]" : "[data-node]",
    )) {
      const matches =
        (object ? button.dataset.object : button.dataset.node) === key;
      button.tabIndex = matches ? 0 : -1;
      if (moveFocus && matches) button.focus({ preventScroll: true });
    }
  }
  _toggle(node, expanded = !this._expanded.has(node.key)) {
    expanded ? this._expanded.add(node.key) : this._expanded.delete(node.key);
    this._focused = node.key;
    this._treeDirty = true;
    if (expanded) this._loadDatabase(node);
    this._render();
    this._focus(node.key);
  }
  _selectObject(node) {
    this._selected = node.key;
    this._objectFocus = node.key;
    this._pruneDrafts();
    this._renderViewer(true);
    for (const row of this.shadowRoot.querySelectorAll("[data-object]"))
      row.setAttribute("aria-selected", String(row.dataset.object === node.key));
    this._updateEditor();
    this._focus(node.key);
    this._emit("object-select", {
      databaseId: node.databaseId,
      collectionId: node.collectionId,
      object: node.object,
    });
  }
  async _onClick(event) {
    const retry = event.target.closest("[data-load-database]");
    if (retry) return this._emit("database-expand", { databaseId: this._nodes.get(retry.dataset.loadDatabase).id });
    if (event.target.closest("[data-build-query]")) {
      const collection = this._nodes.get(this._collection), state = this._queryState();
      if (!collection || this._busy || state.pending || collection.loading) return;
      return this._emit("build-query", {
        databaseId: collection.databaseId, collectionId: collection.id, text: state.text,
        apply: (query) => {
          if (this._queryState() !== state) throw new Error("The selected collection changed. Reopen the builder.");
          state.text = format(query);
          state.error = "";
          this._render();
          return this.shadowRoot.querySelector(".query-input");
        },
      });
    }
    const scope = event.target.closest("[data-delete-scope]");
    if (scope) {
      if (this._busy) return;
      const node = this._nodes.get(scope.dataset.deleteScope);
      return this._emit("delete-scope", node.type === "database" ? { databaseId: node.id } : { databaseId: node.databaseId, collectionId: node.id });
    }
    if (event.target.closest("[data-clear-query]"))
      return this._runQuery(true);
    const selected = this._nodes.get(this._selected),
      draft = this._draft(selected);
    const attach = event.target.closest("[data-attach-file]"),
      open = event.target.closest("[data-open-file]");
    if (attach || open) {
      if (!selected || selected.readOnly || this._busy || draft.pending || (attach && (draft.text !== draft.base || draft.uncertain))) return;
      return this._emit(attach ? "attach-file" : "open-file", {
        databaseId: selected.databaseId, collectionId: selected.collectionId,
        objectId: selected.object._id ?? selected.object.id, original: JSON.parse(draft.base),
      });
    }
    if (event.target.closest("[data-save]"))
      return this._write("save-object", selected);
    if (event.target.closest("[data-undo]")) {
      if (!draft || this._busy || draft.pending) return;
      if (draft.confirmDelete) {
        draft.confirmDelete = false;
        return this._updateEditor();
      }
      this._drafts.delete(selected.key);
      this._render();
      return;
    }
    if (event.target.closest("[data-delete]")) {
      if (!draft || this._busy || draft.pending || draft.uncertain) return;
      if (draft.confirmDelete) return this._write("delete-object", selected);
      draft.confirmDelete = true;
      draft.error = "";
      this._updateEditor();
      return;
    }
    if (event.target.closest("[data-manage-collection]")) {
      const collection = this._nodes.get(this._collection);
      if (collection)
        this._emit("manage-collection", {
          databaseId: collection.databaseId,
          collectionId: collection.id,
        });
      return;
    }
    const load = event.target.closest("[data-load-objects]");
    if (load) {
      const c = this._nodes.get(this._collection);
      return this._emit("load-objects", {
        databaseId: c.databaseId,
        collectionId: c.id,
        more: load.dataset.more === "true",
      });
    }
    if (event.target.closest("[data-add-database]"))
      return this._emit("create-database");
    if (event.target.closest("[data-add-objects]")) {
      const collection = this._nodes.get(this._collection);
      if (collection)
        this._emit("create-objects", {
          databaseId: collection.databaseId,
          collectionId: collection.id,
        });
      return;
    }
    const addCollection = event.target.closest("[data-add-collection]");
    if (addCollection)
      return this._emit("create-collection", {
        databaseId: this._nodes.get(addCollection.dataset.addCollection).id,
      });
    if (event.target.closest("[data-copy]")) {
      const selected = this._nodes.get(this._selected);
      if (!selected) return;
      try {
        await navigator.clipboard.writeText(this._draft(selected).text);
        if (this._selected !== selected.key) return;
        const button = this.shadowRoot.querySelector("[data-copy]");
        if (button) {
          button.innerHTML = svg("check");
          button.setAttribute("aria-label", "Object JSON copied");
        }
        this.shadowRoot.querySelector('[role="status"]').textContent =
          "JSON copied";
      } catch {
        this.shadowRoot.querySelector('[role="status"]').textContent =
          "Select the JSON and copy it manually.";
        this.shadowRoot.querySelector(".json")?.focus();
      }
      return;
    }
    const button = event.target.closest("[data-node],[data-object]");
    if (!button) return;
    const node = this._nodes.get(
      button.dataset.node || button.dataset.object,
    );
    if (node.type === "database") return this._toggle(node);
    if (node.type === "collection")
      return this.selectCollection(node.databaseId, node.id);
    this._selectObject(node);
  }
  _onKeyDown(event) {
    if (
      event.target.matches(".query-input") &&
      event.key === "Enter" &&
      (event.metaKey || event.ctrlKey) &&
      !event.isComposing
    ) {
      event.preventDefault();
      if (!event.repeat) this._runQuery();
      return;
    }
    if (
      event.target.matches(".json") &&
      (event.metaKey || event.ctrlKey) &&
      event.key.toLowerCase() === "s"
    ) {
      event.preventDefault();
      this._write("save-object", this._nodes.get(this._selected));
      return;
    }
    const button = event.target.closest("[data-node],[data-object]");
    if (
      !button ||
      ![
        "ArrowDown",
        "ArrowUp",
        "ArrowRight",
        "ArrowLeft",
        "Home",
        "End",
      ].includes(event.key)
    )
      return;
    const node = this._nodes.get(
      button.dataset.node || button.dataset.object,
    );
    event.preventDefault();
    if (node.type === "object") {
      const objects = this._nodes
        .get(node.parent)
        .children.map((key) => this._nodes.get(key));
      const index = objects.indexOf(node);
      if (event.key === "ArrowLeft") return this._focus(node.parent);
      if (event.key === "ArrowRight")
        return this.shadowRoot.querySelector(".json")?.focus();
      const next =
        event.key === "Home"
          ? objects[0]
          : event.key === "End"
            ? objects.at(-1)
            : objects[
                Math.max(
                  0,
                  Math.min(
                    objects.length - 1,
                    index + (event.key === "ArrowDown" ? 1 : -1),
                  ),
                )
              ];
      this._selectObject(next);
    } else {
      const visible = this._visibleNodes(),
        index = visible.indexOf(node);
      let next;
      if (event.key === "ArrowDown")
        next = visible[Math.min(index + 1, visible.length - 1)];
      if (event.key === "ArrowUp") next = visible[Math.max(index - 1, 0)];
      if (event.key === "Home") next = visible[0];
      if (event.key === "End") next = visible.at(-1);
      if (event.key === "ArrowRight") {
        if (node.type === "database") {
          if (!this._expanded.has(node.key)) return this._toggle(node, true);
          next = this._nodes.get(node.children[0]);
        } else {
          this.selectCollection(node.databaseId, node.id);
          next = this._nodes.get(this._objectFocus);
        }
      }
      if (event.key === "ArrowLeft") {
        if (node.type === "database" && this._expanded.has(node.key))
          return this._toggle(node, false);
        next = this._nodes.get(node.parent);
      }
      if (next) this._focus(next.key);
    }
    this.shadowRoot.activeElement?.scrollIntoView({ block: "nearest" });
  }
}
if (!customElements.get("objy-data-explorer"))
  customElements.define("objy-data-explorer", DataExplorer);
