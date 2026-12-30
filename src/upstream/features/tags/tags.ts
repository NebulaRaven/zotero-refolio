import type { ElementProps, TagElementProps } from "zotero-plugin-toolkit";
import type { NestedTagsControlIcon, TagElement } from '../../../types/ui.ts';
import { refreshItemsViews,requireItemsView } from "../../utils/zoteroPane.ts";
import { getPref,setPref } from "../../utils/prefs.ts";
import ColorRNA_default from "color-rna";
import { appendOwnedEntry } from "../../utils/ownedResource.ts";
import { requireCollectionsView } from "../../utils/zoteroPane.ts";
import { getElements } from "../../utils/dom.ts";
import { getString, getErrorMessage } from "../../utils/locale.ts";
import { buildMenuPopup } from "../../platform/zotero/menu.ts";
import { registerNotify } from "../../platform/zotero/notifier.ts";
import { createCountInvalidator } from "../collections/collectionItemCountData.ts";
import { spLibraryRenamePlan,spRemoveTags,spRenameTags,spRequireEditableLibrary,spTagWithin } from "../../../core/tags.ts";
import { isEnabel,registerShortcut } from "../../utils/base.ts";
import { getSelectedReaderAnnotations,getWindowReader } from "../../utils/reader.ts";
  // Tags of the items Zotero.Items.getAll() returns: every item of the library, child notes, attachments
  // and annotations included, except those in the trash.
  const TAG_ITEMS = `SELECT T.name, GROUP_CONCAT(I.itemID) FROM items I
    JOIN itemTags IT ON (IT.itemID=I.itemID) JOIN tags T ON (T.tagID=IT.tagID)
    WHERE I.libraryID=? AND I.itemID NOT IN (SELECT itemID FROM deletedItems)`;
  // The items for which item.topLevelItem.inCollection() holds for one of the collections: top-level items filed
  // directly in them, their child notes and attachments, and the annotations and embedded images below those.
  const collectionTree = (count: number) => `WITH RECURSIVE collectionTree(itemID) AS (
      SELECT CI.itemID FROM collectionItems CI WHERE CI.collectionID IN (${Array(count).fill("?").join()})
        AND NOT EXISTS (SELECT 1 FROM itemNotes N WHERE N.itemID=CI.itemID AND N.parentItemID IS NOT NULL)
        AND NOT EXISTS (SELECT 1 FROM itemAttachments A WHERE A.itemID=CI.itemID AND A.parentItemID IS NOT NULL)
        AND NOT EXISTS (SELECT 1 FROM itemAnnotations X WHERE X.itemID=CI.itemID)
      UNION SELECT C.itemID FROM itemNotes C JOIN collectionTree P ON (C.parentItemID=P.itemID)
      UNION SELECT C.itemID FROM itemAttachments C JOIN collectionTree P ON (C.parentItemID=P.itemID)
      UNION SELECT C.itemID FROM itemAnnotations C JOIN collectionTree P ON (C.parentItemID=P.itemID)
    )`;
  const GROUP_BY_TAG = "GROUP BY T.name ORDER BY T.name";
  /** Each tag with the ids of the items carrying it, in the library or under the collections' top-level items. */
  export async function getTagItems(libraryID: number, collectionIDs?: number[], zotero = Zotero) {
    const tags: Array<[tag: string, itemIDs: number[]]> = [];
    const sql = collectionIDs
      ? `${collectionTree(collectionIDs.length)} ${TAG_ITEMS} AND I.itemID IN (SELECT itemID FROM collectionTree) ${GROUP_BY_TAG}`
      : `${TAG_ITEMS} ${GROUP_BY_TAG}`;
    // Zotero.DB.queryAsync() returns rows only for statements that start with SELECT, not WITH, so read them here.
    await zotero.DB.queryAsync(sql, [...collectionIDs ?? [], libraryID], {
      onRow: (row: mozIStorageRow) => {
        tags.push([row.getUTF8String(0), row.getUTF8String(1).split(",").map(Number)]);
      }
    });
    return tags;
  }
  /** One level of the nested tags. `path` is the tag up to that level without its #; `id` holds a full tag below it and the level. */
  interface TagNode { number: number; items: Set<number>; children: Record<string, TagNode>; id: string; path: string; }
  const getTagPath = (tag: string) => tag.replace(/^#\s*/, "");
  export var Tags = class _Tags {
    declare active: boolean;
    declare cleanups: Array<() => void | Promise<void>>;
    declare linkSymbol: string;
    declare props: { icon: { size: number; right: number; svg: string; }; item: { padding: number; }; tree: { size: number; }; color: { hover: string; select: string; }; sorted: string[]; };
    declare plainTags: Array<[tag: string, itemIDs: number[]]>;
    declare searchJoinMode: "all" | "any";
    declare annotationsID: string;
    declare nestedTagsID: string;
    declare state: Record<string, { select?: boolean; collapse?: boolean }>;
    /** Paths carried by the listed items, and by items that only the tag filter hides; parent levels included. */
    declare tagsIn: { items: Set<string>; collection: Set<string>; };
    declare tagsIns: Map<string, { items: Set<string>; collection: Set<string> }>;
    declare _cachedSortMode: number | null;
    declare containerID: string;
    declare onSelect: any;
    declare nestedTags: Record<string, TagNode>;
    declare nestedTagsContainer: HTMLElement;
    declare container: HTMLElement;
    declare libraryID: number | undefined;
    private searchText = "";
    private searchInvalid = false;
    private matchesSearch: ((segment: string) => boolean) | undefined;
    /** The items of each collection tree row in view, before and after the tag filter. */
    private rowItems = new Map<string, { all: Zotero.Item[]; shown: Zotero.Item[] }>();
    private viewID: string | undefined;
    private updateTimer: number | undefined;
    private changing = false;
    private timers = new Set<number>();
    private renderGeneration = 0;
    private initGeneration = 0;

    schedule(callback: () => void | Promise<void>, delay = 0) {
      if (!this.active) return undefined;
      const generation = this.renderGeneration;
      const timer = this.window.setTimeout(() => {
        this.timers.delete(timer);
        Promise.resolve().then(() => {
          if (this.active && generation === this.renderGeneration) return callback();
        }).catch(error => ztoolkit.log("Nested tag update failed", error));
      }, delay);
      this.timers.add(timer);
      return timer;
    }
    cancelTimer(timer: number | undefined) {
      if (timer === undefined) return;
      this.window.clearTimeout(timer);
      this.timers.delete(timer);
    }
    clearRenderTimers() {
      this.renderGeneration++;
      for (const timer of this.timers) this.window.clearTimeout(timer);
      this.timers.clear();
      this.updateTimer = undefined;
    }

    declare libraryView: _ZoteroTypes.LibraryView | undefined;
    /** The window that shows the panel. */
    declare window: Window;
    /** A panel with an onSelect callback only offers the tags of `libraryID`; without one it filters the items list. */
    constructor(containerID = "zotero-tag-selector", onSelect: ((textTag: string) => void) | undefined = undefined, libraryView?: _ZoteroTypes.LibraryView, libraryID?: number, owner: Window = libraryView?.ownerDocument.defaultView ?? window) {
      this.libraryView = libraryView;
      this.window = owner;
      this.libraryID = libraryID;
      this.active = true;
      this.cleanups = [];
      this.linkSymbol = "/";
      this.props = {
        icon: {
          size: 10,
          right: 3,
          svg: ""
        },
        item: {
          padding: 6
        },
        tree: {
          size: 2
        },
        color: {
          hover: "#e4e4e4",
          select: "#4072e5"
          // select: "#9384D1"
        },
        sorted: [getString("ui-tag-ascending"), getString("ui-tag-descending"), getString("ui-frequency-ascending"), getString("ui-frequency-descending")]
      };
      this.plainTags = [];
      this.searchJoinMode = "all";
      this.annotationsID = "zotero-item-pane-message-box";
      this.nestedTagsID = "nested-tags-container";
      /**
       * 用于记录层级标签的选择状态和折叠状态，使得刷新时候保持，以标签路径为键
       */
      this.state = Object.create(null);
      this.tagsIn = {
        items: new Set(),
        collection: new Set()
      };
      this.tagsIns = new Map();
      this._cachedSortMode = null;
      this.containerID = containerID;
      this.onSelect = onSelect;
      this.props.icon.svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${this.props.icon.size}" height="${this.props.icon.size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="svg-icon right-triangle"><path d="M3 8L12 17L21 8"></path></svg>`;
      try {
        this.prepare();
      } catch (error) {
        this.destroy();
        throw error;
      }
    }
    /**
     * 用于执行只需要执行一次的逻辑
     */
    prepare() {
      const c = new ColorRNA_default(this.props.color.select);
      const [red, green, blue] = c.rgb();
      const doc = this.window.document;
      const styles = ztoolkit.UI.createElement(doc, "style", {
        namespace: "html",
        id: `${this.containerID}-nested-tags-style`,
        properties: {
          innerHTML: `
          .nested-tags-control-icon {
            margin: 0 .5em;
            padding: 5px;
            transition: opacity .23s;
          }
          .tag-selector, .nested-tags-box {
            border-top: var(--material-border-quarternary);
            align-items: center;
          }

          #${this.nestedTagsID} .item {
            margin: .1em 0;
            transition: background-color .1s linear, opacity .1s linear;
          }
          #${this.annotationsID} * {
            transition: background-color .1s linear;
          }
          #${this.nestedTagsID} .item:hover {
            cursor: pointer;
            background-color: ${this.props.color.hover};
          }
          #${this.nestedTagsID} .item:not(.not-in-items):not(.selected):hover {
            background-color: rgba(${red}, ${green}, ${blue}, .23) !important;
          }
          #${this.nestedTagsID} .item.selected:hover {
            background-color: rgba(${red}, ${green}, ${blue}, 1);
          }
          #${this.nestedTagsID} .item.not-in-items {
            opacity: 1;
          }
          #${this.nestedTagsID} .item.not-in-collection {
            opacity: .23;
            cursor: default;
          }
          #${this.nestedTagsID}:not(.display-all-tags) .item.not-in-collection {
            display: none;
          }
          #${this.nestedTagsID} .item.selected {
            color: white;
            background-color: rgba(${red}, ${green}, ${blue}, .9);
          }
          :is(#zotero-tag-selector, .zotero-tag-selector) {
            display: flex;
            flex-direction: column;
            align-items: center;

          }
          
          :is(#zotero-tag-selector, .zotero-tag-selector) .tag-selector-list  {
            height: auto !important;
          }
          .nested-search-box .icon {
            display: flex;
            justify-content: center;
            align-items: center;
            opacity: 0.8;
          }
          .nested-search-box .icon:hover {
            opacity: 1
          }

          .menu-item:hover{
            background-color: var(--color-quinary-on-sidepane);
          }
        `
        }
      });
      doc.documentElement.appendChild(styles);
      this.cleanups.push(() => styles.remove());
      if (this.onSelect) {
        return;
      }
      const filterItems = (items: Zotero.Item[], row: Zotero.CollectionTreeRow) => {
        const rows = this.getRows();
        if (!this.active || !rows.includes(row)) return items;
        const viewID = rows.map(({ id }) => id).sort().join();
        if (viewID !== this.viewID) {
          // Tags selected in another collection may not even be listed in this one.
          this.viewID = viewID;
          this.clearSelect();
          this.rowItems.clear();
        }
        const selected = this.getSelectedPaths();
        const shown = selected.length ? items.filter(item => this.matchesSelection(item, selected)) : items;
        this.rowItems.set(row.id, { all: items, shown });
        this.queueTagsUpdate();
        return shown;
      };
      // The zotero-patches feature installs the getItems patch before the nested-tags feature starts.
      this.cleanups.push(appendOwnedEntry(addon.data.patch.getItems!.data, filterItems));
      const collectionsView = this.libraryView?.collectionsView ?? requireCollectionsView();
      const changed = () => addon.hooks.onCollectionSelect(this);
      collectionsView.onSelect.addListener(changed);
      this.cleanups.push(() => {
        collectionsView.onSelect.removeListener(changed);
      });
      const logFailure = (error: unknown) => ztoolkit.log("Nested tag update failed", error);
      const tagChanges = createCountInvalidator(() => { this.reload().catch(logFailure); }, 1000, this.window);
      this.cleanups.push(() => tagChanges.cancel(), registerNotify(["item-tag", "collection-item", "item"], (event, type) => {
        // Of the item events only these change which items count; tag edits send "item-tag" as well.
        if (type !== "item" || event === "trash" || event === "restore") tagChanges.notify();
      }));
      for (const pref of ["tagSelector.displayAllTags", "recursiveCollections"]) {
        const observer = Zotero.Prefs.registerObserver(pref, () => {
          // The panel is rebuilt when the user switches back to it from the native list.
          if (this.nestedTagsContainer?.style.display !== "none") this.init(true).catch(logFailure);
        });
        this.cleanups.push(() => Zotero.Prefs.unregisterObserver(observer));
      }
    }
    destroy() {
      if (!this.active) {
        return;
      }
      this.active = false;
      this.initGeneration++;
      this.clearRenderTimers();
      for (const cleanup of this.cleanups.splice(0).reverse()) {
        try {
          cleanup();
        } catch (error) {
          ztoolkit.log("Failed to clean up nested tags", error);
        }
      }
      this.container?.querySelectorAll(".nested-tags").forEach(node => {
        node.remove();
      });
      this.container?.childNodes.forEach(node => {
        const element = node as HTMLElement;
        if (element.style) {
          element.style.display = "";
        }
      });
      this.rowItems.clear();
      this.plainTags = [];
      this.tagsIn = {
        items: new Set(),
        collection: new Set()
      };
      this.tagsIns = new Map();
      this.state = Object.create(null);
      this.onSelect = undefined;
      if (addon.api.tagsUI === this) {
        delete addon.api.tagsUI;
      }
    }
    /** The collection tree rows whose items the list shows; several when the user selects several. */
    private getRows(): Zotero.CollectionTreeRow[] {
      if (this.onSelect) return [];
      const itemsView = this.libraryView?.itemsView ?? ZoteroPane.itemsView;
      return itemsView && itemsView.collectionTreeRows || [];
    }
    private async refreshItems() {
      await (this.libraryView?.itemsView ?? requireItemsView()).refreshAndMaintainSelection();
    }
    private getSelectedPaths() {
      return Object.keys(this.state).filter(path => this.state[path].select);
    }
    /** The paths of an item's nested tags; those of a PDF's annotations count for the PDF as well. */
    private getItemPaths(item: Zotero.Item) {
      const tags = item.getTags().map(({ tag }) => tag);
      if (item.isPDFAttachment()) {
        for (const annotation of item.getAnnotations()) tags.push(...annotation.getTags().map(({ tag }) => tag));
      }
      return tags.filter(tag => _Tags.getTagMatch(tag)).map(getTagPath);
    }
    private matchesSelection(item: Zotero.Item, selected: string[]) {
      const paths = this.getItemPaths(item);
      const matches = (parent: string) => paths.some(path => spTagWithin(path, parent, this.linkSymbol));
      return this.searchJoinMode === "any" ? selected.some(matches) : selected.every(matches);
    }
    private queueTagsUpdate() {
      this.updateTimer ??= this.schedule(() => {
        this.updateTimer = undefined;
        if (this.nestedTagsContainer?.style.display !== "none") this.updateTagsIn();
      });
    }
    /**
     * 确保container已初始化
     * @param force 不经任何条件判断
     * @returns
     */
    async init(force = false) {
      if (!this.active) {
        return;
      }
      const generation = ++this.initGeneration;
      if (!this.container) {
        this.container = (this.libraryView ? this.libraryView.getElement(this.containerID) : this.window.document.querySelector<HTMLElement>("#" + this.containerID))!;
        if (!this.container) return;
        this.restoreWhenRedrawn();
      }
      await this.readRowItems();
      const plainTags = await this.getPlainTags();
      if (!this.active || generation !== this.initGeneration) {
        return;
      }
      this.tagsIns = new Map();
      if (!force) {
        if (
        // 与上次状态相同
        plainTags.length === this.plainTags.length && JSON.stringify(plainTags) === JSON.stringify(this.plainTags) ||
        // this._state == JSON.stringify(this.state)
        // 未处于当前视图
        this.nestedTagsContainer?.style.display == "none") {
          this.updateNodes();
          return;
        }
      }
      this.plainTags = plainTags;
      const filterChanged = this.dropMissingSelection();
      getElements(this.container.children).forEach(e => e.style.display = "none");
      this.nestedTags = this.getNestedTags();
      this.refresh();
      if (filterChanged) await this.refreshItems();
    }
    /**
     * Read the items of the rows again, which passes them through the filter of this panel.
     * Zotero adds new items to the list without asking the row, and may have loaded the list before this panel existed.
     */
    private async readRowItems(rows = this.getRows()) {
      await Promise.all(rows.map(row => row.getItems()));
    }
    /** Zotero draws its tag selector into an emptied element when the user shows it again. */
    private restoreWhenRedrawn() {
      const observer = new this.container.ownerDocument.defaultView!.MutationObserver(() => {
        if (this.nestedTagsContainer && !this.nestedTagsContainer.isConnected && this.container.querySelector(".tag-selector")) {
          this.init(true).catch(error => ztoolkit.log("Nested tag update failed", error));
        }
      });
      observer.observe(this.container, { childList: true });
      this.cleanups.push(() => observer.disconnect());
    }
    /** Show tag changes made elsewhere, leaving the search box and the scroll position alone. */
    async reload() {
      if (!this.active || this.changing) return;
      if (!this.nestedTagsContainer) return this.init();
      if (!this.nestedTagsContainer.isConnected || this.nestedTagsContainer.style.display === "none") return;
      const generation = ++this.initGeneration;
      // Zotero lists duplicates anew only when items are trashed or restored. Reading them here would search the
      // whole library again, and until that ends a click selects a single item instead of its set.
      await this.readRowItems(this.getRows().filter(row => !row.isDuplicates()));
      const plainTags = await this.getPlainTags();
      if (!this.active || generation !== this.initGeneration) return;
      const filtered = this.getSelectedPaths().length > 0;
      this.plainTags = plainTags;
      this.dropMissingSelection();
      this.nestedTags = this.getNestedTags();
      this.renderTags();
      this.tagsIns = new Map();
      this.updateTagsIn();
      // Items that gained or lost a selected tag enter or leave the list.
      if (filtered) await this.refreshItems();
    }
    clearSelect() {
      Object.keys(this.state).forEach(key => this.state[key].select = false);
    }
    /** Unselect tags that no longer exist in view, which the user could not unselect. Returns whether there were any. */
    private dropMissingSelection() {
      const missing = this.getSelectedPaths().filter(parent => !this.plainTags.some(([tag]) => spTagWithin(getTagPath(tag), parent, this.linkSymbol)));
      for (const path of missing) this.state[path].select = false;
      return missing.length > 0;
    }
    /** Text between slashes is a regular expression; other text is matched as typed, ignoring case. */
    setSearch(text: string) {
      this.searchText = text;
      this.searchInvalid = false;
      this.matchesSearch = undefined;
      if (!text.trim()) return;
      const pattern = text.trim().match(/^\/(.+)\/(\w*)$/);
      if (!pattern) {
        const typed = text.toLowerCase();
        this.matchesSearch = segment => segment.toLowerCase().includes(typed);
        return;
      }
      try {
        const regex = new RegExp(pattern[1], pattern[2]);
        this.matchesSearch = segment => {
          // One pattern serves every tag; a global or sticky one must not resume where the last tag left off.
          regex.lastIndex = 0;
          return regex.test(segment);
        };
      } catch {
        // renderTags() tells the user about the pattern.
        this.searchInvalid = true;
        this.matchesSearch = () => false;
      }
    }
    /** The libraries whose tags the panel lists, each with the collections it is limited to, or undefined for all of it. */
    private getScope() {
      const scope = new Map<number, Set<number> | undefined>();
      const displayAllTags = Zotero.Prefs.get("tagSelector.displayAllTags"), recursive = Zotero.Prefs.get("recursiveCollections");
      for (const row of this.getRows()) {
        // The row for all feeds belongs to no library.
        const libraryID: number = row.ref.libraryID ?? Zotero.Libraries.userLibraryID;
        if (displayAllTags || !row.isCollection()) {
          scope.set(libraryID, undefined);
          continue;
        }
        const collectionIDs = scope.has(libraryID) ? scope.get(libraryID) : new Set<number>();
        // Another selected row already covers the whole library.
        if (!collectionIDs) continue;
        const collection = row.ref as Zotero.Collection;
        collectionIDs.add(collection.id);
        if (recursive) for (const { id } of collection.getDescendents(false, "collection", false)) collectionIDs.add(id);
        scope.set(libraryID, collectionIDs);
      }
      if (!scope.size) scope.set(this.libraryID ?? Zotero.Libraries.userLibraryID, undefined);
      return scope;
    }
    /** Every nested tag in scope with the ids of its items, sorted by name. */
    async getPlainTags() {
      const found = new Map<string, number[]>();
      for (const [libraryID, collectionIDs] of this.getScope()) {
        for (const [tag, itemIDs] of await getTagItems(libraryID, collectionIDs && [...collectionIDs])) {
          if (_Tags.getTagMatch(tag)) found.set(tag, [...found.get(tag) ?? [], ...itemIDs]);
        }
      }
      return [...found].sort(([a], [b]) => a < b ? -1 : 1);
    }
    /** The tags that match the search text as a tree. A level counts each item below it once. */
    getNestedTags() {
      const nestedTags: Record<string, TagNode> = Object.create(null);
      for (const [plainTag, itemIDs] of this.plainTags) {
        if (this.matchesSearch && !plainTag.split(this.linkSymbol).some(this.matchesSearch)) continue;
        const splitTags = getTagPath(plainTag).split(this.linkSymbol);
        let children = nestedTags;
        for (let j = 0; j < splitTags.length; j++) {
          const node = children[splitTags[j]] ??= {
            number: 0,
            items: new Set(),
            children: Object.create(null),
            id: JSON.stringify([plainTag, j]),
            path: splitTags.slice(0, j + 1).join(this.linkSymbol)
          };
          for (const itemID of itemIDs) node.items.add(itemID);
          node.number = node.items.size;
          children = node.children;
        }
      }
      return nestedTags;
    }
    /**
     * 用于#标签获取映射后的标签名，也用于嵌套标签视图的标签验证
     * @param tag 要匹配的标签名称
     * @returns 如果和正则匹配，返回括号里的内容，不匹配则返回空
     */
    static getTagMatch(tag) {
      try {
        const regex = _Tags.getTagMatchRegex(getPref(`textTagsColumn.match`));
        if (!regex) {
          return tag;
        }
        // The pattern is reused, so a sticky one must not resume where the previous tag's match ended.
        regex.lastIndex = 0;
        const arr = tag.match(regex);
        return arr && (arr.slice(1).join("") || arr[0]) || "";
      } catch {
        return tag;
      }
    }
    private static tagMatchCache: { rawString: string; regex: RegExp | null } | undefined;
    /** Compile the pattern once per preference value: the item tree matches every tag of every row it draws. */
    static getTagMatchRegex(rawString: string) {
      if (_Tags.tagMatchCache && _Tags.tagMatchCache.rawString === rawString) {
        return _Tags.tagMatchCache.regex;
      }
      let regex: RegExp | null;
      try {
        const res = rawString.match(/\/(.+)\/(\w*)/);
        if (res) {
          regex = new RegExp(res[1], res[2]);
        } else if (rawString.startsWith("~~")) {
          regex = new RegExp(`^([^${rawString.slice(2)}].+)`);
        } else {
          regex = new RegExp(`^${rawString}(.+)`);
        }
      } catch {
        // An invalid pattern leaves every tag as it is.
        regex = null;
      }
      _Tags.tagMatchCache = { rawString, regex };
      return regex;
    }
    updateTagsIn() {
      if (!this.rowItems.size) {
        return;
      }
      const rows = [...this.rowItems.values()];
      const all = new Set(rows.flatMap(row => row.all)), shown = new Set(rows.flatMap(row => row.shown));
      const ids = (items: Set<Zotero.Item>) => Array.from(items, item => item.id).sort((a, b) => a - b);
      const cacheKey = JSON.stringify([ids(all), ids(shown)]);
      let tagsIn = this.tagsIns.get(cacheKey);
      if (!tagsIn) {
        tagsIn = {
          items: new Set(),
          collection: new Set()
        };
        for (const item of all) {
          const paths = shown.has(item) ? tagsIn.items : tagsIn.collection;
          for (const path of this.getItemPaths(item)) {
            if (paths.has(path)) continue;
            const segments = path.split(this.linkSymbol);
            segments.forEach((_, index) => paths.add(segments.slice(0, index + 1).join(this.linkSymbol)));
          }
        }
        if (this.tagsIns.size >= 50) this.tagsIns.delete(this.tagsIns.keys().next().value!);
        this.tagsIns.set(cacheKey, tagsIn);
      }
      this.tagsIn = tagsIn;
      this.updateNodes();
    }
    private updateNodes() {
      getElements<TagElement>(this.nestedTagsContainer?.querySelectorAll(".item") || []).forEach(e => e.update());
    }
    /**
     * 刷新
     */
    refresh() {
      if (!this.active) {
        return;
      }
      this.clearRenderTimers();
      const schedule = this.schedule.bind(this);
      const cancelTimer = this.cancelTimer.bind(this);
      this.container.querySelector("#nested-tags-container")?.remove();
      this.container.querySelector(".nested-tags")?.remove();
      const nestedTagsContainer = this.nestedTagsContainer = ztoolkit.UI.appendElement({
        tag: "div",
        id: this.nestedTagsID,
        classList: ["nested-tags"].concat(Zotero.Prefs.get("tagSelector.displayAllTags") ? ["display-all-tags"] : []),
        styles: {
          height: "100px",
          // overflowY: "hidden",
          flex: "1 1 auto",
          display: "flex",
          // width: `${ZoteroPane.tagSelector.getContainerDimensions().width}px`,
          width: `100%`,
          flexDirection: "column",
          justifyContent: "space-between",
          alignItems: "center"
        }
      }, this.container);
      const box = ztoolkit.UI.appendElement({
        tag: "div",
        classList: ["nested-tags-box"],
        styles: {
          width: "calc(100% - 10px)",
          padding: "5px",
          height: "100%",
          overflowX: "",
          overflowY: "auto"
        },
        listeners: [{
          type: "dblclick",
          listener: async () => {
            this.setSearch("");
            this.clearSelect();
            await this.refreshItems();
            await this.init(true);
          }
        }]
      }, this.nestedTagsContainer);
      let timer;
      const searchBox = ztoolkit.UI.appendElement({
        tag: "div",
        classList: ["tag-selector-filter-pane"],
        styles: {
          width: "95%"
        },
        children: [{
          tag: "div",
          classList: ["tag-selector-filter-container"],
          children: [{
            tag: "div",
            classList: ["search"],
            children: [{
              tag: "input",
              attributes: {
                type: "search",
                placeholder: getString("filter-nested-tags")
              },
              properties: {
                value: this.searchText
              },
              listeners: [{
                type: "input",
                listener: () => {
                  const inputNode = searchBox.querySelector("input");
                  const clearNode = searchBox.querySelector(".clear");
                  const searchText = inputNode.value;
                  if (searchText.length) {
                    clearNode.style.display = "";
                  } else {
                    clearNode.style.display = "none";
                  }
                  cancelTimer(timer);
                  timer = schedule(() => this.search(searchText), 500);
                }
              }]
            }, {
              tag: "div",
              classList: ["search-cancel-button", "clear"],
              styles: {
                display: this.searchText ? "" : "none"
              },
              listeners: [{
                type: "click",
                listener: () => {
                  const inputNode = searchBox.querySelector("input");
                  const clearNode = searchBox.querySelector(".clear");
                  inputNode.value = "";
                  clearNode.style.display = "none";
                  cancelTimer(timer);
                  this.search("");
                }
              }]
            }]
          }]
        }]
      }, this.nestedTagsContainer);
      const tagSelector = this.container.querySelector<HTMLElement>(".tag-selector")!;
      this.updateTagsIn();
      this.renderTags();
      const icons = {
        sort: `<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="svg-icon lucide-sort-asc"><path d="M11 11h4"></path><path d="M11 15h7"></path><path d="M11 19h10"></path><path d="M9 7 6 4 3 7"></path><path d="M6 6v14"></path></svg>`,
        nest: `<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="svg-icon lucide-folder-tree"><path d="M13 10h7a1 1 0 0 0 1-1V6a1 1 0 0 0-1-1h-2.5a1 1 0 0 1-.8-.4l-.9-1.2A1 1 0 0 0 15 3h-2a1 1 0 0 0-1 1v5a1 1 0 0 0 1 1Z"></path><path d="M13 21h7a1 1 0 0 0 1-1v-3a1 1 0 0 0-1-1h-2.88a1 1 0 0 1-.9-.55l-.44-.9a1 1 0 0 0-.9-.55H13a1 1 0 0 0-1 1v5a1 1 0 0 0 1 1Z"></path><path d="M3 3v2c0 1.1.9 2 2 2h3"></path><path d="M3 3v13c0 1.1.9 2 2 2h3"></path></svg>`,
        collapse: {
          true: `<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="svg-icon lucide-chevrons-up-down"><path d="m7 15 5 5 5-5"></path><path d="m7 9 5-5 5 5"></path></svg>`,
          false: `<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="svg-icon lucide-chevrons-down-up"><path d="m7 20 5-5 5 5"></path><path d="m7 4 5 5 5-5"></path></svg>`
        }
      };
      const containerID = this.containerID;
      const initializeTags = this.init.bind(this);
      const tagState = this.state;
      let isAllCollapse = true;
      const controlNode = ztoolkit.UI.insertElementBefore({
        tag: "div",
        classList: ["nested-tags"],
        styles: {
          margin: "5px auto",
          height: "30px",
          display: "flex",
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "center",
          width: "100px"
        },
        children: [{
          tag: "toolbarbutton",
          classList: ["nested-tags-control-icon"],
          properties: {
            innerHTML: icons.sort
          },
          listeners: [{
            type: "click",
            listener: event => {
              const x = event.screenX;
              const y = event.screenY;
              const children: TagElementProps[] = [];
              const selectedIndex = Number(getPref(`nestedTags.sorted`));
              for (let i = 0; i < this.props.sorted.length; i++) {
                children.push({
                  tag: "menuitem",
                  attributes: {
                    label: this.props.sorted[i],
                    type: "checkbox",
                    checked: getPref(`nestedTags.sorted`) == String(i) || undefined
                  },
                  listeners: [{
                    type: "command",
                    listener: async () => {
                      setPref(`nestedTags.sorted`, String(i));
                      await this.init(true);
                    }
                  }]
                });
                if (i == 1) {
                  children.push({
                    tag: "menuseparator"
                  });
                }
              }
              const menuPopup = buildMenuPopup({
                window: this.window,
                x,
                y
              }, children);
              menuPopup.querySelectorAll("menuitem").forEach((e, i) => {
                e.style.fontWeight = selectedIndex == i ? "bold" : "normal";
              });
            }
          }]
        }, {
          tag: "toolbarbutton",
          classList: ["nested-tags-control-icon"],
          properties: {
            innerHTML: icons.nest
          },
          listeners: [{
            type: "click",
            listener: async function (this: NestedTagsControlIcon) {
              const node = this;
              if (nestedTagsContainer.style.display == "none") {
                nestedTagsContainer.style.display = "flex";
                schedule(() => {
                  if (containerID == "zotero-tag-selector") {
                    initializeTags(true);
                  }
                }, 230);
                tagSelector.style.display = "none";
                node.parentNode?.childNodes.forEach(e => {
                  if (e != node) {
                    if (e.timer) {
                      cancelTimer(e.timer);
                    }
                    e.style.display = "";
                    e.style.opacity = "0";
                    schedule(() => {
                      e.style.opacity = "0.85";
                    }, 1);
                  }
                });
                node.style.backgroundColor = "";
                node.style.opacity = "0.85";
                node.style.color = "#5a5a5a";
              } else {
                nestedTagsContainer.style.display = "none";
                tagSelector.style.display = "";
                node.parentNode?.childNodes.forEach(e => {
                  if (e != node) {
                    e.style.opacity = "0";
                    e.timer = schedule(() => {
                      e.style.display = "none";
                    }, 230);
                  }
                });
                node.style.display = "";
                node.style.backgroundColor = "hsla(201, 17%, 68%, 0.15)";
                node.style.color = "hsl(201, 17%, 68%)";
              }
            }
          }]
        }, {
          tag: "toolbarbutton",
          classList: ["nested-tags-control-icon"],
          properties: {
            innerHTML: icons.collapse.true
          },
          listeners: [{
            type: "click",
            listener: function (this: NestedTagsControlIcon) {
              const _isAllCollapse = isAllCollapse;
              const toggle = async node => {
                let nodes = [...node.querySelectorAll(".item .collapse")];
                if (!_isAllCollapse) {
                  nodes = nodes.reverse();
                }
                for (let i = 0; i < nodes.length; i++) {
                  const e = nodes[i];
                  if ((tagState[e.key] ??= {}).collapse == _isAllCollapse) {
                    e.click();
                    if (_isAllCollapse) {
                      schedule(() => {
                        toggle(e.tree);
                      }, 10);
                    }
                  }
                }
              };
              toggle(box);
              isAllCollapse = !isAllCollapse;
              this.innerHTML = icons.collapse[String(isAllCollapse)];
            }
          }]
        }]
      }, this.container.childNodes[0]);
    }
    private search(text: string) {
      this.setSearch(text);
      this.nestedTags = this.getNestedTags();
      this.renderTags();
    }
    /** Draw this.nestedTags into the existing panel. */
    private renderTags() {
      const box = this.nestedTagsContainer.querySelector<HTMLElement>(".nested-tags-box")!;
      const { scrollTop } = box;
      box.replaceChildren();
      if (this.searchInvalid) {
        ztoolkit.UI.appendElement({
          tag: "div",
          styles: {
            opacity: ".6"
          },
          properties: {
            textContent: getString("ui-tag-search-invalid")
          }
        }, box);
        return;
      }
      this._cachedSortMode = Number(getPref(`nestedTags.sorted`));
      this.render(box, this.nestedTags, 0);
      this._cachedSortMode = null;
      box.scrollTop = scrollTop;
    }
    /**
     * 用于渲染一个父节点下的一个层级的标签
     * nestedTags本身可看作一个children
     * @param parent
     * @param children
     * @param margin
     */
    render(parent, children: Record<string, TagNode>, margin = 0) {
      const sortedTags = this.getSortedTags(children);
      for (const tag of sortedTags) {
        const key = children[tag].path;
        (this.state[key] ??= {}).collapse ??= true;
        const itemNode = ztoolkit.UI.appendElement({
          tag: "div",
          classList: ["item"],
          styles: {
            borderRadius: "3px",
            height: "1.8em",
            lineHeight: "1.8em",
            padding: `0 ${this.props.item.padding}px`
          },
          children: [{
            tag: "div",
            styles: {
              display: "flex",
              flexDirection: "row",
              justifyContent: "space-between"
            },
            children: [{
              tag: "div",
              styles: {
                display: "flex",
                flexDirection: "row",
                alignItems: "center",
                width: "80%"
              },
              children: [{
                tag: "div",
                id: "tag",
                styles: {
                  width: "100%",
                  whiteSpace: "nowrap",
                  overflow: "hidden",
                  textOverflow: "ellipsis"
                },
                properties: {
                  innerText: tag,
                  textContent: tag
                },
                listeners: [{
                  type: "click",
                  listener: async event => {
                    if (this.onSelect) {
                      itemNode.classList.toggle("selected");
                      const [plainTag, index] = JSON.parse(children[tag].id);
                      const textTag = plainTag[0] + plainTag.slice(1).split("/").slice(0, index + 1).join("/");
                      this.onSelect(textTag);
                      return;
                    }
                    if (itemNode.classList.contains("not-in-collection")) {
                      return;
                    }
                    const ctrlKey = Zotero.isMac ? event.metaKey : event.ctrlKey;
                    this.searchJoinMode = ctrlKey ? "any" : "all";
                    if (itemNode.classList.contains("not-in-items") && !ctrlKey) {
                      this.clearSelect();
                    }
                    this.state[key].select = !this.state[key].select;
                    this.updateNodes();
                    await this.refreshItems();
                  }
                }, {
                  type: "mouseup",
                  listener: async event => {
                    if (event.button == 2) {
                      const x = event.screenX;
                      const y = event.screenY;
                      const [plainTag, index] = JSON.parse(children[tag].id);
                      const orignalTagName = plainTag[0] + plainTag.slice(1).split("/").slice(0, index + 1).join("/");
                      const orignalEndTagName = orignalTagName.split("/").slice(-1)[0];
                      const matchedTags = new Set<string>(), libraryIDs: number[] = [];
                      for (const libraryID of this.getScope().keys()) {
                        const names = (await Zotero.Tags.getAll(libraryID)).map(entry => entry.tag).filter(name => spTagWithin(name, orignalTagName, this.linkSymbol));
                        if (names.length) libraryIDs.push(libraryID);
                        for (const name of names) matchedTags.add(name);
                      }
                      buildMenuPopup({
                        window: this.window,
                        x,
                        y
                      }, [{
                        tag: "menuitem",
                        attributes: {
                          label: getString("ui-rename")
                        },
                        listeners: [{
                          type: "command",
                          listener: async () => {
                            const io: { tagName: any; } & { _lastButtonId?: string; unloadLock?: { promise: Promise<void> } } = {
                              tagName: orignalTagName
                            };
                            const win = new ztoolkit.Dialog(2, 1).addCell(0, 0, {
                              tag: "input",
                              namespace: "html",
                              id: "tag-name",
                              attributes: {
                                "data-prop": "value",
                                "data-bind": "tagName",
                                type: "text"
                              },
                              styles: {
                                height: "20px"
                              }
                            }).addButton(getString("ui-rename"), "tag-rename").addButton(getString("ui-cancel"), "tag-cancel").setDialogData(io).open(getString("ui-tag"));
                            await io.unloadLock!.promise;
                            const newTagName = io.tagName;
                            if (io._lastButtonId === "tag-rename" && orignalTagName !== newTagName) {
                              await this.changeTags(async () => {
                                // A library that cannot take the new name keeps the others from being changed as well.
                                for (const libraryID of libraryIDs) await spLibraryRenamePlan(Zotero, libraryID, orignalTagName, newTagName, this.linkSymbol);
                                for (const libraryID of libraryIDs) await spRenameTags(Zotero, libraryID, orignalTagName, newTagName, this.linkSymbol);
                                this.moveState(getTagPath(orignalTagName), getTagPath(newTagName.trim()));
                              });
                            }
                          }
                        }]
                      }, {
                        tag: "menuitem",
                        attributes: {
                          label: getString("ui-tag-color")
                        },
                        listeners: [{
                          type: "command",
                          listener: async () => {
                            const oldColor = addon.api.storage?.get({
                              key: "Coloring"
                            }, orignalTagName)?.color;
                            const newColor = this.window.prompt(getString("ui-enter-tag-color"), oldColor || "");
                            if (newColor) {
                              await addon.api.storage?.set({
                                key: "Coloring"
                              }, orignalTagName, {
                                color: newColor
                              });
                            }
                            await refreshItemsViews();
                          }
                        }]
                      }, {
                        tag: "menuseparator"
                      }, {
                        tag: "menuitem",
                        attributes: {
                          label: getString("ui-copy-tag")
                        },
                        listeners: [{
                          type: "command",
                          listener: () => {
                            new ztoolkit.Clipboard().addText(orignalEndTagName, "text/unicode").copy();
                          }
                        }]
                      }, {
                        tag: "menuitem",
                        attributes: {
                          label: getString("ui-copy-full-tag")
                        },
                        listeners: [{
                          type: "command",
                          listener: () => {
                            new ztoolkit.Clipboard().addText(orignalTagName, "text/unicode").copy();
                          }
                        }]
                      }, {
                        tag: "menuseparator"
                      }, {
                        tag: "menuitem",
                        attributes: {
                          label: getString("ui-remove")
                        },
                        listeners: [{
                          type: "command",
                          listener: async () => {
                            if (this.window.confirm(getString(matchedTags.size > 1 ? "ui-remove-tags-confirm" : "ui-remove-tag-confirm", { args: { tag: orignalTagName, count: matchedTags.size } }))) {
                              await this.changeTags(async () => {
                                for (const libraryID of libraryIDs) spRequireEditableLibrary(Zotero, libraryID);
                                for (const libraryID of libraryIDs) await spRemoveTags(Zotero, libraryID, orignalTagName, this.linkSymbol);
                              });
                            }
                          }
                        }]
                      }, {
                        tag: "menuseparator"
                      }, {
                        tag: "menuitem",
                        attributes: {
                          label: getString("ui-clear-filter")
                        },
                        listeners: [{
                          type: "command",
                          listener: async () => {
                            this.clearSelect();
                            await this.init(true);
                            await this.refreshItems();
                          }
                        }]
                      }]);
                    }
                  }
                }]
              }]
            }, {
              tag: "span",
              id: "number",
              styles: {
                borderRadius: "3px"
              },
              properties: {
                innerText: children[tag].number,
                textConetnt: children[tag].number
              }
            }]
          }]
        }, parent);
        const subTags = Object.values(children[tag].children);
        let collapseNode: any;
        itemNode.update = () => {
          // Every tag of the library can be added, so the popup has nothing to mark or hide.
          if (this.onSelect) return;
          const selected = Boolean(this.state[key].select);
          // A selected tag stays available even when nothing matches, or its filter could not be removed.
          const inItems = selected || this.tagsIn.items.has(key), inCollection = this.tagsIn.collection.has(key);
          itemNode.classList.toggle("selected", selected);
          itemNode.classList.toggle("not-in-items", !inItems && inCollection);
          itemNode.classList.toggle("not-in-collection", !inItems && !inCollection);
          if (collapseNode) {
            const expandable = Zotero.Prefs.get("tagSelector.displayAllTags") || subTags.some(({ path }) =>
              this.tagsIn.items.has(path) || this.tagsIn.collection.has(path) || this.state[path]?.select);
            collapseNode.style.display = expandable ? "" : "none";
          }
        };
        if (subTags.length) {
          const tree = ztoolkit.UI.appendElement({
            tag: "div",
            classList: ["tree"],
            styles: {
              borderLeft: `${this.props.tree.size}px solid var(--fill-quarternary)`,
              marginLeft: `${this.props.item.padding + this.props.icon.size / 2 - this.props.tree.size / 2}px`,
              paddingLeft: `${this.props.icon.size / 2 + this.props.icon.right}px`
            }
          }, parent);
          collapseNode = ztoolkit.UI.insertElementBefore({
            tag: "div",
            classList: ["collapse"],
            styles: {
              marginRight: `${this.props.icon.right}px`,
              transform: this.state[key].collapse ? "rotate(-90deg)" : "",
              transition: "transform 100ms ease-in-out"
            },
            properties: {
              innerHTML: this.props.icon.svg,
              key,
              tree
            },
            listeners: [{
              type: "click",
              listener: async () => {
                const duration = 150;
                const transition = `max-height ${duration}ms ease-in-out, opacity ${duration}ms ease-in-out`;
                this.state[key].collapse = !this.state[key].collapse;
                collapseNode.style.transform = this.state[key].collapse ? "rotate(-90deg)" : "";
                tree.style.overflow = "hidden";
                tree.style.transition = "none";
                const treeEl = tree;
                (treeEl._collapseTimers || []).forEach(id => this.cancelTimer(id));
                treeEl._collapseTimers = [];
                const track = id => {
                  treeEl._collapseTimers.push(id);
                };
                if (this.state[key].collapse) {
                  tree.style.maxHeight = this.window.getComputedStyle(tree)!.height;
                  tree.style.transition = transition;
                  track(this.schedule(() => {
                    tree.style.maxHeight = "0px";
                  }, 0));
                  track(this.schedule(() => {
                    tree.replaceChildren();
                  }, duration));
                } else {
                  tree.style.maxHeight = "";
                  this.render(...args);
                  track(this.schedule(() => {
                    const height = this.window.getComputedStyle(tree)!.height;
                    tree.style.transition = transition;
                    tree.style.maxHeight = "0px";
                    this.schedule(() => {
                      tree.style.maxHeight = height;
                    }, 0);
                  }, 0));
                }
                track(this.schedule(() => {
                  tree.style.maxHeight = "";
                  tree.style.transition = "";
                }, duration));
              }
            }]
          }, itemNode.querySelector("#tag"));
          const args: Parameters<InstanceType<typeof Tags>["render"]> = [tree, children[tag].children, margin + this.props.item.padding + this.props.icon.size + this.props.icon.right];
          if (!this.state[key].collapse) {
            this.render(...args);
          }
        }
        itemNode.update();
      }
    }
    /** Change tags in the database, then show the result; the notifications sent on the way are covered by the final init(). */
    private async changeTags(change: () => Promise<void>) {
      this.changing = true;
      try {
        await change();
      } catch (error) {
        this.window.alert(getErrorMessage(error));
      } finally {
        this.changing = false;
      }
      await this.init(true);
    }
    /** Keep a renamed tag and its subtags selected and expanded. */
    private moveState(from: string, to: string) {
      for (const path of Object.keys(this.state)) {
        if (!spTagWithin(path, from, this.linkSymbol)) continue;
        this.state[to + path.slice(from.length)] = this.state[path];
        delete this.state[path];
      }
    }
    getSortedTags(children) {
      let sortedTags;
      switch (this._cachedSortMode ?? Number(getPref(`nestedTags.sorted`))) {
        case 0:
          sortedTags = Object.keys(children).sort((a, b) => a > b ? 1 : -1);
          break;
        case 1:
          sortedTags = Object.keys(children).sort((a, b) => a > b ? 1 : -1).reverse();
          break;
        case 2:
          sortedTags = Object.keys(children).sort((a, b) => children[a].number - children[b].number);
          break;
        case 3:
          sortedTags = Object.keys(children).sort((a, b) => children[b].number - children[a].number);
          break;
        default:
          sortedTags = Object.keys(children);
      }
      return sortedTags;
    }
  };
  export async function initTags(shutdownSignal, libraryView?: _ZoteroTypes.LibraryView) {
    const pane = libraryView ?? ZoteroPane;
    await Zotero.Promise.delay(1000);
    if (shutdownSignal?.aborted || !addon.data.alive) {
      return;
    }
    while (!shutdownSignal?.aborted && addon.data.alive && !pane.tagSelector) {
      await pane.toggleTagSelector();
      await Zotero.Promise.delay(1000);
    }
    if (shutdownSignal?.aborted || !addon.data.alive || !pane.tagSelector) {
      return;
    }
    const tagsUI = new Tags(undefined, undefined, libraryView);
    addon.api.tagsUI = tagsUI;
    tagsUI.schedule(() => tagsUI.init(), 1000);
    return () => tagsUI.destroy();
  }
  /**
   * The menu of a tag works on the tag selector of the pane, which has another current tag and possibly another library
   * than the popup, or is missing in a Zotero 11 window that only shows a reader. While a menu opened in the popup runs,
   * the pane hands out the popup's selector. The returned function ends this.
   */
  function lendTagSelector({ document, setTimeout, ZoteroPane: pane }: _ZoteroTypes.MainWindow, popup: Element, tagSelector) {
    const menu = document.querySelector("#tag-menu");
    let openedInPopup = false, own: PropertyDescriptor | undefined;
    const handleOpen = (event: Event) => {
      openedInPopup = popup.contains(event.target as Element);
    };
    const giveBack = () => {
      if (own) Object.defineProperty(pane, "tagSelector", own);
      own = undefined;
    };
    const lend = () => {
      if (!openedInPopup || own) return;
      const lent = { value: tagSelector, configurable: true, enumerable: true, writable: true };
      // The pane of Zotero 10 has no such property until its tag selector is shown.
      own = Object.getOwnPropertyDescriptor(pane, "tagSelector") ?? { ...lent, value: undefined };
      Object.defineProperty(pane, "tagSelector", lent);
      setTimeout(giveBack);
    };
    document.addEventListener("contextmenu", handleOpen, true);
    menu?.addEventListener("command", lend, true);
    return () => {
      giveBack();
      document.removeEventListener("contextmenu", handleOpen, true);
      menu?.removeEventListener("command", lend, true);
    };
  }
  export class AddTags {
    declare active: boolean;
    declare popupGeneration: number;
    declare unregisterShortcut: () => void;
    declare popupTagSelector: any;
    declare popupTagsUI: InstanceType<typeof Tags> | undefined;
    /** The window that shows the popup. */
    declare popupWindow: _ZoteroTypes.MainWindow | undefined;
    declare returnTagSelector: (() => void) | undefined;

    constructor() {
      this.active = true;
      this.popupGeneration = 0;
      addon.api.addTagsUI = this;
      this.unregisterShortcut = registerShortcut("addTags.shortcut", event => {
        this.show(event.view.browsingContext.topChromeWindow);
      });
    }
    destroy() {
      if (!this.active) {
        return;
      }
      this.active = false;
      this.popupGeneration += 1;
      this.unregisterShortcut();
      this.closePopup();
      if (addon.api.addTagsUI === this) {
        delete addon.api.addTagsUI;
      }
    }
    /** Tag what is selected or open in the window where the shortcut was pressed. */
    async show(win = Zotero.getMainWindow()) {
      if (!this.active) {
        return;
      }
      const generation = ++this.popupGeneration;
      const id = "AddTags-zotero-tag-selector-container";
      this.closePopup();
      const { addTo, targetItems } = await this.getTargets(win);
      if (!this.active || generation !== this.popupGeneration) {
        return;
      }
      if (!targetItems.length) {
        win.alert(getString("ui-tag-no-target"));
        return;
      }
      if (targetItems.some(item => !item.isEditable())) {
        win.alert(getString("ui-tag-target-read-only"));
        return;
      }
      // Zotero 10 draws a tag selector only in its main window, which shows the popup for a separate reader window too.
      const owner = win.TagSelectorContainer ? win : Zotero.getMainWindow();
      const { document } = owner;
      this.popupWindow = owner;
      let tagSelector!: _ZoteroTypes.RefolioTagSelector;
      const tagsContainer = ztoolkit.UI.appendElement({
        tag: "div",
        namespace: "html",
        id,
        styles: {
          display: "flex",
          // Its controls need the tag selector, which is still being created.
          visibility: "hidden",
          left: `${document.documentElement.scrollWidth / 2 - 200}px`,
          top: `${document.documentElement.scrollHeight / 2 - 200}px`,
          width: "400px",
          height: "400px",
          flexDirection: "column",
          justifyContent: "center",
          position: "fixed",
          // zIndex: "999",
          padding: "10px",
          // paddingBottom: ".5em",
          backgroundColor: "var(--material-background)",
          transition: `opacity .23s linear`,
          "-moz-user-select": "text",
          boxShadow: "0 4px 24px rgb(0 0 0 / 20%)",
          borderRadius: "8px",
          // maxHeight: "300px",
          userSelect: "text"
        },
        listeners: [],
        children: [{
          tag: "div",
          namespace: "html",
          styles: {
            width: "100%",
            height: "100%",
            display: "flex",
            flexDirection: "column"
          },
          id: "AddTags-zotero-tag-selector"
        }, {
          tag: "div",
          classList: ["search"],
          styles: {
            display: "flex",
            alignItems: "center",
            justifyContent: "center"
          },
          children: [{
            tag: "input",
            id: "selected-tags",
            styles: {
              margin: "0 2.5%"
            },
            attributes: {
              type: "text",
              placeholder: getString("tags-selected-placeholder")
            },
            listeners: [{
              type: "input",
              listener: function (event) {
                ztoolkit.log(tagSelector);
                const input = event.currentTarget;
                tagSelector.selectedTags = new Set(input.value.split("; ").filter(Boolean));
                ztoolkit.log(tagSelector.selectedTags);
              }
            }]
          }]
        }, {
          tag: "div",
          classList: ["mid-buttons"],
          styles: {
            margin: "5px 0",
            height: "30px",
            display: "flex",
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between"
          },
          children: [{
            tag: "radiogroup",
            id: "add-to",
            namespace: "xul",
            children: [{
              tag: "hbox",
              children: [{
                tag: "radio",
                id: "add-to-item",
                attributes: {
                  value: "Item",
                  label: getString("ui-item"),
                  disabled: "true"
                }
              }, {
                tag: "radio",
                id: "add-to-annotation",
                attributes: {
                  value: "Annotation",
                  label: getString("ui-annotation"),
                  disabled: "true"
                }
              }, {
                tag: "radio",
                id: "add-to-note",
                attributes: {
                  value: "Note",
                  label: getString("ui-note"),
                  disabled: "true"
                }
              }, {
                tag: "radio",
                id: "add-to-attachment",
                attributes: {
                  value: "Attachment",
                  label: getString("ui-attachment"),
                  disabled: "true"
                }
              }]
            }]
          }]
        }, {
          tag: "div",
          classList: ["end-buttons"],
          styles: {
            display: "flex",
            justifyContent: "end"
          },
          children: [{
            tag: "div",
            classList: ["info"],
            styles: {
              flexGrow: "1",
              textAlign: "left",
              display: "flex",
              flexDirection: "row",
              justifyContent: "start",
              alignItems: "center",
              paddingLeft: ".5em",
              opacity: ".7"
            },
            children: [{
              tag: "toolbarbutton",
              namespace: "xul",
              classList: ["refresh"],
              styles: {
                width: "28px",
                height: "28px",
                "list-style-image": `url("chrome://zotero/skin/20/universal/sync.svg")`,
                fill: "currentColor",
                cursor: "pointer"
              },
              listeners: [{
                type: "command",
                listener: async event => {
                  tagSelector.collectionTreeRows = libraryRows();
                  tagSelector.setState({
                    showAutomatic: Zotero.Prefs.get("tagSelector.showAutomatic")
                  });
                  tagSelector.selectedTags.clear();
                  await onSelect();
                  tagSelector.searchBoxRef.current.handleClear();
                  const tagSelectorList = tagsContainer.querySelector(".tag-selector-list");
                  if (tagSelectorList) {
                    tagSelectorList.style.height = "";
                  }
                  tagsContainer.querySelectorAll(".nested-tags-box .selected").forEach(e => e.classList.remove("selected"));
                }
              }]
            }, {
              tag: "span",
              classList: ["tags-num"],
              properties: {
                innerText: getString("ui-select-tags")
              }
            }]
          }, {
            namespace: "xul",
            tag: "button",
            id: "add",
            attributes: {
              label: getString("ui-add"),
              default: "true"
            },
            styles: {
              marginRight: "1em"
            },
            listeners: [{
              type: "click",
              // 添加标签
              listener: async () => {
                let selecedTags = tagSelector.selectedTags;
                ztoolkit.log(tagSelector.selectedTags);
                if (selecedTags.size == 0) {
                  const filterInputs = [...tagsContainer.querySelectorAll(".tag-selector-filter-container input")];
                  const inputTag = filterInputs.map(i => i.value).filter(Boolean)[0];
                  if (!inputTag) {
                    owner.alert(getString("ui-select-or-enter-tag"));
                    return;
                  } else if (owner.confirm(getString("ui-add-tag-confirm", { args: { tag: inputTag } }))) {
                    selecedTags = new Set([inputTag]);
                  } else {
                    return;
                  }
                }
                try {
                  for (const targetItem of targetItems) {
                    for (const tag of selecedTags) {
                      targetItem.addTag(tag);
                    }
                    await targetItem.saveTx();
                  }
                } catch (error) {
                  owner.alert(getErrorMessage(error));
                  return;
                }
                this.closePopup(tagsContainer);
              }
            }]
          }, {
            namespace: "xul",
            tag: "button",
            id: "cancel",
            attributes: {
              label: getString("ui-cancel")
            },
            listeners: [{
              type: "click",
              listener: () => {
                this.closePopup(tagsContainer);
              }
            }]
          }]
        }]
      }, document.documentElement);
      const libraryID = targetItems[0].libraryID;
      const tree = ZoteroPane.libraryView?.collectionsView ?? ZoteroPane.libraryViews?.find(view => view.loaded)?.collectionsView ?? ZoteroPane.collectionsView;
      const libraryRows = () => {
        const row = tree && tree.getRowIndexByID("L" + libraryID);
        return tree && typeof row === "number" ? [tree.getRow(row)] : [];
      };
      tagsContainer.querySelector("#add-to").value = addTo;
      tagsContainer.querySelector(`#add-to radio[value=${addTo}]`)?.removeAttribute("disabled");
      this.addDragEvent(tagsContainer);
      const onSelect = async () => {
        const state = await tagSelector.getTagsAndScope();
        // The nested tags below list these.
        if (isEnabel("tags")) state.tags = state.tags.filter(i => !i.tag.startsWith("#"));
        tagSelector.setState(state);
        const tagsNumNode = tagsContainer.querySelector(".info .tags-num");
        const selectedTagsNode = tagsContainer.querySelector("#selected-tags");
        if (tagSelector.selectedTags.size > 0) {
          tagsNumNode.innerText = getString("ui-selected-tag-count", { args: { count: tagSelector.selectedTags.size } });
          selectedTagsNode.value = [...tagSelector.selectedTags].join("; ");
        } else {
          tagsNumNode.innerText = getString("ui-select-tags");
          selectedTagsNode.value = "";
        }
      };
      const selectorNode = tagsContainer.querySelector("#AddTags-zotero-tag-selector");
      try {
        // Zotero 11 has one selector class per window and takes the element; Zotero 10 takes its id.
        tagSelector = owner.TagSelectorContainer
          ? await owner.TagSelectorContainer.init(selectorNode, { container: tagsContainer, onSelection: onSelect })
          : await Zotero.TagSelector.init(selectorNode, { container: id, onSelection: onSelect });
      } catch (error) {
        tagsContainer.remove();
        throw error;
      }
      if (!this.active || generation !== this.popupGeneration) {
        tagSelector.uninit();
        tagsContainer.remove();
        return;
      }
      this.popupTagSelector = tagSelector;
      this.returnTagSelector = lendTagSelector(owner, tagsContainer, tagSelector);
      owner.tagSelector = tagSelector;
      await tagSelector.onItemViewChanged({
        libraryID,
        collectionTreeRows: libraryRows()
      });
      await onSelect();
      if (!this.active || generation !== this.popupGeneration) {
        return;
      }
      if (isEnabel("tags")) {
        const tagsUI = new Tags("AddTags-zotero-tag-selector", textTag => {
          if (tagSelector.selectedTags.has(textTag)) {
            tagSelector.selectedTags.delete(textTag);
          } else {
            tagSelector.selectedTags.add(textTag);
          }
          onSelect();
        }, undefined, libraryID, owner);
        this.popupTagsUI = tagsUI;
        await tagsUI.init();
        if (!this.active || generation !== this.popupGeneration) {
          return;
        }
      }
      tagsContainer.querySelector(".tag-selector").style["border-top"] = "none";
      tagsContainer.querySelector(".tag-selector-actions")?.remove();
      tagsContainer.style.visibility = "";
      if (owner !== win) owner.focus();
      tagsContainer.focus();
      const inputNodes = [...tagsContainer.querySelectorAll(".tag-selector-filter-container input")];
      inputNodes.forEach(inputNode => {
        inputNode.addEventListener("keypress", e => {
          if (e.key == "Escape") {
            tagsContainer.querySelector("#cancel").click();
          } else if (e.key == "Enter") {
            tagsContainer.querySelector("#add").click();
          }
        });
      });
      // The second search box belongs to the nested tags, which cover the native list.
      (inputNodes[1] ?? inputNodes[0])?.focus();
      return tagSelector;
    }
    /** The items that get the tags, and the kind of item to name in the popup. */
    async getTargets({ document, Zotero_Tabs, ZoteroPane }: _ZoteroTypes.MainWindow): Promise<{ addTo: string; targetItems: Zotero.Item[] }> {
      if (Zotero_Tabs && (Zotero_Tabs.selectedIsLibrary ?? Zotero_Tabs.selectedID === "zotero-pane")) {
        return { addTo: "Item", targetItems: ZoteroPane.getSelectedItems() };
      }
      const reader = getWindowReader(document.defaultView);
      const frame = document.activeElement as HTMLIFrameElement | null;
      const src = frame?.src || "";
      const editor = src.includes("editor") && Zotero.Notes._editorInstances.find(instance => instance._iframeWindow === frame?.contentWindow);
      if (editor) return { addTo: "Note", targetItems: [editor._item] };
      if (!reader) return { addTo: "Item", targetItems: [] };
      if (src.includes("reader")) {
        const annoArr = await getSelectedReaderAnnotations(reader._internalReader._primaryView);
        if (annoArr.length > 0) {
          // The annotations are selected in the open reader, so their items exist.
          return { addTo: "Annotation", targetItems: annoArr.map(anno => Zotero.Items.getByLibraryAndKey(anno.libraryID || reader._item.libraryID, anno.id) as Zotero.Item) };
        }
      }
      if (src.includes("reader") || src.includes("editor")) return { addTo: "Attachment", targetItems: [reader._item] };
      // A standalone attachment has no parent item, so its tags go on the attachment itself.
      return { addTo: "Item", targetItems: [reader._item.parentItem ?? reader._item] };
    }
    closePopup(container?) {
      this.popupTagsUI?.destroy();
      this.popupTagsUI = undefined;
      this.returnTagSelector?.();
      this.returnTagSelector = undefined;
      this.popupTagSelector?.uninit();
      if (this.popupWindow?.tagSelector === this.popupTagSelector) {
        delete this.popupWindow?.tagSelector;
      }
      this.popupTagSelector = undefined;
      (container ?? this.popupWindow?.document.querySelector("#AddTags-zotero-tag-selector-container"))?.remove();
      this.popupWindow = undefined;
    }
    /**
     * Ctrl + 拖拽
     * @param node
     */
    addDragEvent(node) {
      let posX;
      let posY;
      let currentX;
      let currentY;
      let isDragging = false;
      function handleMouseDown(event) {
        if (!event.ctrlKey && !event.metaKey) {
          return;
        }
        if (["input", "textarea"].includes(event.target.localName) || event.target.classList.contains("tag")) {
          return;
        }
        posX = node.offsetLeft - event.clientX;
        posY = node.offsetTop - event.clientY;
        isDragging = true;
      }
      function handleMouseUp(event) {
        isDragging = false;
      }
      function handleMouseMove(event) {
        if (isDragging) {
          currentX = event.clientX + posX;
          currentY = event.clientY + posY;
          node.style.left = currentX + "px";
          node.style.top = currentY + "px";
        }
      }
      node.addEventListener("mousedown", handleMouseDown);
      node.addEventListener("mouseup", handleMouseUp);
      node.addEventListener("mousemove", handleMouseMove);
    }
  };

