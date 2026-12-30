import { getString,getErrorMessage } from "../../utils/locale.ts";
import type { GraphData } from '../../../core/models.ts';
import { setPref } from "../../utils/prefs.ts";
import { getPref } from "../../utils/prefs.ts";
import { replaceOwnedProperty } from "../../utils/ownedResource.ts";
import { spReadGraphTheme } from "../../../app/graphTheme.ts";
import { config } from "../../config.ts";
import { spFilterGraph,spGraphLabel,spSharedGraph } from "../../../core/graph.ts";
import { getFirstSelectedCollection,getFirstSelectedLibraryID,selectionValues } from "../../utils/zoteroSelection.ts";
import { spBuildGraphControls,spInitialGraphMode,spMakeGraphResizable } from "../../../app/graphControls.ts";
import { spElement } from "../../../app/ui.ts";
import { spGetCitationGraph } from "../../../app/citations.ts";
import { spPromptEmptyCitationGraph } from "../../../app/citationPrompts.ts";
import { registerNotify } from "../../platform/zotero/notifier.ts";
  export class GraphView {
    declare active: boolean;
    declare status: HTMLParagraphElement;
    declare tooltip: HTMLDivElement;
    declare genealogyPanel: HTMLDivElement;
    declare genealogyData: GraphData;
    declare cancelGenealogy: () => void;
    declare syncControls: () => void;
    declare refreshCitationPanels?: () => Promise<void> | undefined;
    declare syncGenealogyAuthors: () => void;
    declare getGenealogyGraph: () => GraphData;
    declare showGenealogyPerson: (id: string, expanded?: boolean) => void;
    declare cleanups: Array<() => void | Promise<void>>;
    declare timers: Set<number>;
    declare animationFrames: Set<number>;
    declare _prefObserverID: any;
    declare _onSelectHandler: (() => void) | null;
    declare onUnload: () => void;
    declare refreshGraphView: (selectionChanged?: boolean) => Promise<void>;
    declare refreshGeneration: number;
    declare positions: Map<any, any>;
    declare modeFunction: Record<string, (items: Zotero.Item[]) => GraphData | Promise<GraphData>>;
    declare mode: string;
    declare _themeMedia: MediaQueryList | null;
    declare renderer: any;
    declare graph: GraphData | undefined;
    declare rawGraph: { key: string; graph: GraphData } | undefined;
    declare rawGraphVersion: number;
    declare container: any;
    declare resizer: any;
    declare renderedContext: any;
    declare frame: HTMLIFrameElement;
    declare rendererReady: Promise<void> | undefined;
    declare selectionTimer: number | undefined;

    declare libraryView: _ZoteroTypes.LibraryView | undefined;
    private owner?: Window;
    private get ownerWindow() { return this.owner ?? window; }
    /** The item list this graph belongs to. ZoteroPane.getSelectedItems() and getSortedItems() answer for the selected
     *  tab instead, which may be a reader. */
    get itemsView() { return (this.libraryView ?? ZoteroPane).itemsView || undefined; }
    /** The libraries selected in the left pane, whose items can be listed together. */
    get libraryIDs(): number[] { return selectionValues(this.libraryView?.collectionsView ?? ZoteroPane, "getSelectedLibraryIDs"); }
    private static readonly openViews = new Set<GraphView>();
    private static async refreshAll() {
      await Promise.all([...GraphView.openViews].map(view => view.refreshGraphView()));
    }
    constructor(libraryView?: _ZoteroTypes.LibraryView, ownerWindow = window) {
      this.libraryView = libraryView;
      this.owner = ownerWindow;
      this.active = true;
      this.cleanups = [];
      this.timers = new Set();
      this.animationFrames = new Set();
      this._prefObserverID = null;
      this._onSelectHandler = null;
      this.onUnload = () => this.destroy();
      this.refreshGraphView = async (selectionChanged = false) => {
        if (!this.active || this.container?.style.display === "none" || !this.renderer) {
          return;
        }
        const generation = this.refreshGeneration = (this.refreshGeneration || 0) + 1;
        this.syncControls?.();
        const panels = !selectionChanged && this.refreshCitationPanels?.();
        const graph = await this.getGraph(selectionChanged);
        if (this.active && generation === this.refreshGeneration) this.setData(graph);
        if (panels) await panels;
      };
      this.positions = new Map();
      this.refreshGeneration = 0;
      this.rawGraphVersion = 0;
      this.modeFunction = {
        citations: this.getGraphByCitationLink.bind(this),
        note: this.getGraphByNoteLink.bind(this),
        author: this.getGraphByAuthorLink.bind(this),
        tag: this.getGraphByTagLink.bind(this)
      };
      if (getPref("function.citationGraph.enable") === false) delete this.modeFunction.citations;
      if (getPref("function.genealogy.enable") !== false) this.modeFunction.genealogy = () => this.getGenealogyGraph?.() || { nodes: {} };
      this.mode = spInitialGraphMode(Object.keys(this.modeFunction))!;
      this.ownerWindow.addEventListener("unload", this.onUnload, {
        once: true
      });
      this.init().catch(error => {
        if (this.active) {
          ztoolkit.log("Failed to initialize graph view", error);
        }
      });
      GraphView.openViews.add(this);
      addon.api.refreshGraphView = GraphView.refreshAll;
    }
    async init() {
      this.observeLibraryChanges();
      await this.createContainer();
      if (!this.active) {
        return;
      }
      this.registerButton();
      this.observeTheme();
    }
    observeTheme() {
      const media = this._themeMedia = this.ownerWindow.matchMedia("(prefers-color-scheme: dark)")!;
      const update = () => {
        if (this.active) this.setTheme();
      };
      media.addEventListener("change", update);
      this.cleanups.push(() => {
        media.removeEventListener("change", update);
        this._themeMedia = null;
      });
      const prefKey = "browser.theme.toolbar-theme";
      this._prefObserverID = Zotero.Prefs.registerObserver(prefKey, update, true);
      update();
    }
    destroy() {
      if (!this.active) {
        return;
      }
      this.active = false;
      this.ownerWindow.removeEventListener("unload", this.onUnload);
      for (const timer of this.timers) {
        this.ownerWindow.clearTimeout(timer);
      }
      this.timers.clear();
      for (const frame of this.animationFrames) {
        this.ownerWindow.cancelAnimationFrame(frame);
      }
      this.animationFrames.clear();
      if (this._prefObserverID != null) {
        try {
          Zotero.Prefs.unregisterObserver(this._prefObserverID);
        } catch (error) {
          ztoolkit.log("Failed to unregister graph theme observer", error);
        }
        this._prefObserverID = null;
      }
      for (const cleanup of this.cleanups.splice(0).reverse()) {
        try {
          cleanup();
        } catch (error) {
          ztoolkit.log("Failed to clean up graph view", error);
        }
      }
      try {
        this.renderer?.destroy?.();
      } catch (error) {
        ztoolkit.log("Failed to destroy graph renderer", error);
      }
      this.renderer = undefined;
      try {
        this.container?.remove();
      } catch {}
      this.positions?.clear();
      this.graph = undefined;
      // Also keeps a build still running from caching its graph on the destroyed view.
      this.invalidateRawGraph();
      GraphView.openViews.delete(this);
      if (!GraphView.openViews.size && addon.api.refreshGraphView === GraphView.refreshAll) {
        delete addon.api.refreshGraphView;
      }
    }
    getTheme() {
      const preference = Zotero.Prefs.get("browser.theme.toolbar-theme", true);
      const media = this._themeMedia || this.ownerWindow.matchMedia("(prefers-color-scheme: dark)")!;
      return preference === 0 ? "dark" : preference === 1 ? "light" : media.matches ? "dark" : "light";
    }
    setTheme() {
      if (!this.active || !this.renderer || !this.container || !this.resizer) {
        return;
      }
      const theme = this.getTheme();
      this.container.style.colorScheme = theme;
      const palette = spReadGraphTheme(this.container);
      this.renderer.colors = palette.colors;
      this.renderer.fontFamily = palette.fontFamily;
      this.container.style.backgroundColor = palette.background;
      this.resizer.style.backgroundColor = palette.border;
      this.renderer.containerEl.style.backgroundColor = palette.background;
      const frameDocument = this.renderer.containerEl.ownerDocument;
      frameDocument.documentElement.style.colorScheme = theme;
      frameDocument.documentElement.style.backgroundColor = palette.background;
      frameDocument.body.style.backgroundColor = palette.background;
      frameDocument.body.style.color = palette.text;
      frameDocument.body.style.fontFamily = palette.fontFamily;
      for (const node of this.renderer.nodes || []) if (node.text) node.text.style.fontFamily = palette.fontFamily;
      this.renderer.testCSS();
    }
    registerButton() {
      const node = this.libraryView ? this.libraryView.getElement("zotero-tb-note-add") : document.querySelector("#zotero-tb-note-add");
      const insertionPoint = node?.nextElementSibling;
      if (!insertionPoint) {
        return;
      }
      const tbNode = ztoolkit.UI.insertElementBefore({
        tag: "toolbarbutton",
        id: this.libraryView ? config.addonRef + "-" + this.libraryView.tabID : config.addonRef,
        classList: ["zotero-tb-button"],
        attributes: {
          tooltiptext: getString("ui-feature-graphView"),
          type: "panel"
        },
        children: [{
          namespace: "xul",
          tag: "image",
          styles: {
            listStyleImage: `url(chrome://${config.addonRef}/content/icons/refolio-toolbar.svg)`,
            width: "18px",
            height: "18px"
          }
        }],
        listeners: [{
          type: "click",
          listener: async event => {
            const container = this.container;
            if (!container) {
              return;
            }
            if (container.style.display == "none") {
              container.style.display = "flex";
              setPref(`graphView.enable`, true);
              const firstOpen = !this.rendererReady;
              // With a default view the graph always opens in it. Otherwise it keeps the view last used in this tab.
              if (firstOpen || getPref("graphView.defaultMode") !== "last") {
                this.mode = "";
                this.syncControls();
              }
              await this.ensureRenderer();
              if (!firstOpen) await this.refreshGraphView();
              await this.promptForCitationRelations();
            } else {
              container.style.display = "none";
              setPref(`graphView.enable`, false);
            }
          }
        }]
      }, insertionPoint);
      this.cleanups.push(() => tbNode.remove());
    }
    /**
     * 这里学习connected papers只显示一个姓氏
     * 比较简洁，当前版本使用item.id作为id，无需担心重复问题
     * @param item
     * @returns
     */
    getItemDisplayText(item) {
      return spGraphLabel(item, getPref("graphView.labelField") || "authorYear", getPref("graphView.extraLabelKey") || "Graph Label");
    }
    async getGraphByCitationLink(items) {
      return spGetCitationGraph(items.filter(item => item.isRegularItem?.()));
    }
    async promptForCitationRelations() {
      const libraryID = getFirstSelectedLibraryID(this.libraryView?.collectionsView);
      const current = () => this.active && (!this.libraryView || this.libraryView === ZoteroPane.libraryView) && this.mode === "citations" && this.container?.style.display !== "none"
        && getFirstSelectedLibraryID(this.libraryView?.collectionsView) === libraryID;
      try { await spPromptEmptyCitationGraph(libraryID, current); }
      catch (error) { if (this.active) this.status.textContent = getErrorMessage(error); Zotero.logError(error); }
    }
    async getGraph(selectionChanged = false) {
      const mode = this.mode;
      if (!mode) return { nodes: {} };
      // The trash also lists deleted collections and searches, which have none of the item methods.
      const items = this.itemsView!.getSortedItems().filter(item => item instanceof Zotero.Item);
      const collection = getFirstSelectedCollection(this.libraryView?.collectionsView);
      const context = `${mode}:${getFirstSelectedLibraryID(this.libraryView?.collectionsView)}:${collection?.key || "library"}`;
      if (mode === "genealogy") {
        const genealogy: GraphData = await this.modeFunction[mode](items);
        genealogy.context = context;
        return genealogy;
      }
      const raw = await this.getRawGraph(mode, context, items, selectionChanged);
      const options = {
        scope: getPref("graphView.scope") || "selected", depth: Number(getPref("graphView.depth") || 1),
        minYear: getPref("graphView.minYear") || "", maxYear: getPref("graphView.maxYear") || "",
        hideIsolated: Boolean(getPref("graphView.hideIsolated"))
      };
      const selected = this.itemsView!.getSelectedItems();
      const seeds = mode === "note" && options.scope === "selected"
        ? selected.flatMap(item => item.isRegularItem?.() ? item.getNotes() : [item.id])
        : selected.map(item => item.id);
      const graph = spFilterGraph(raw, seeds, options);
      // Labels are only needed for what is drawn; the filtered nodes are copies, so the raw graph keeps none.
      for (const [id, node] of Object.entries(graph.nodes)) {
        if (node.type !== "item") continue;
        const item = Zotero.Items.get(Number(id));
        if (!item) continue;
        node.label = this.getItemDisplayText(item);
        node.fullLabel = item.getDisplayTitle?.() || item.getField("title") || node.label;
      }
      graph.totalNodes = raw.totalNodes;
      graph.noSelection = options.scope === "selected" && !selected.length;
      graph.yearFiltered = Boolean(options.minYear || options.maxYear);
      return graph;
    }
    // A selection change only refilters, so it reuses the unfiltered graph; any other refresh rebuilds it.
    async getRawGraph(mode: string, context: string, items: Zotero.Item[], selectionChanged: boolean) {
      const key = `${context}:${items.map(item => item.id).join(",")}`;
      if (!selectionChanged) this.invalidateRawGraph();
      else if (this.rawGraph?.key === key) return this.rawGraph.graph;
      const version = this.rawGraphVersion;
      const raw: GraphData = await this.modeFunction[mode](items);
      raw.context = context;
      raw.totalNodes = Object.keys(raw.nodes).length;
      for (const [id, node] of Object.entries(raw.nodes)) {
        if (node.type !== "item") continue;
        const item = Zotero.Items.get(Number(id));
        if (!item) continue;
        let date = "";
        // A child note belongs to the publication year of its paper, not the year it was written.
        const publication = mode === "note" ? item.parentItem || item : item;
        try { date = publication.getField("date") || ""; } catch {}
        const year = String(date).match(/\b(\d{4})\b/);
        node.year = year ? Number(year[1]) : null;
      }
      // A change or rebuild that came while this graph was built may be missing from it.
      if (version === this.rawGraphVersion) this.rawGraph = { key, graph: raw };
      return raw;
    }
    observeLibraryChanges() {
      // The cached graph was built from the items, their tags and the collection contents. Zotero's item tree
      // observes with priority 50 and reselects an edited item, which refreshes the graph, so drop it before that.
      this.cleanups.push(registerNotify(["item", "item-tag", "collection-item"], () => this.invalidateRawGraph(), 40));
    }
    invalidateRawGraph() {
      this.rawGraph = undefined;
      this.rawGraphVersion = (this.rawGraphVersion || 0) + 1;
    }
    async getGraphByNoteLink(items: Zotero.Item[]): Promise<GraphData> {
      const ids = new Set<number>();
      for (const item of items) {
        if (item.itemType === "note") ids.add(item.id);
        else if (item.isRegularItem()) for (const id of item.getNotes()) ids.add(id);
      }
      const nodes: GraphData["nodes"] = {};
      if (!ids.size) return { nodes };
      const notes = await Zotero.Items.getAsync([...ids]);
      for (const note of notes) {
        const links: Record<string, boolean> = {};
        nodes[note.id] = { links, type: "item" };
        // Better Notes names the library of a link: u for My Library, the group ID for a group.
        for (const [, library, key] of note.getNote().matchAll(/zotero:\/\/note\/(u|\d+)\/(\w+)/g)) {
          const libraryID = library === "u" ? Zotero.Libraries.userLibraryID : Zotero.Groups.getLibraryIDFromGroupID(Number(library));
          const target = libraryID && Zotero.Items.getByLibraryAndKey(libraryID, key);
          if (target && target.id !== note.id && !target.deleted && ids.has(target.id)) links[target.id] = true;
        }
        for (const { tag } of note.getTags()) {
          const tagNode = nodes[`tag:${tag}`] ??= { links: {}, type: "tag", label: tag };
          tagNode.links[note.id] = true;
        }
      }
      return { nodes };
    }
    getGraphByAuthorLink(items: Zotero.Item[]) {
      return spSharedGraph(items.filter(item => item.isRegularItem?.()), item => item.getCreators().map(person =>
        [person.firstName, person.lastName].filter(Boolean).join(" ").trim()), "author");
    }
    getGraphByTagLink(items: Zotero.Item[]) {
      return spSharedGraph(items.filter(item => item.isRegularItem?.()), item => item.getTags().map(tag => tag.tag).filter(tag => !tag.startsWith("/")), "tag");
    }
    async createContainer() {
      const doc = this.libraryView?.ownerDocument ?? this.ownerWindow.document;
      const root = this.libraryView ?? doc;
      // Until items load, Zotero shows a loading message and a table placeholder without an id; React clears or
      // replaces both. Ids end in the kind of view and, in further library tabs, the tab id.
      const getTreeNode = () => root.querySelector('.virtualized-table[id^="item-tree-main"]');
      if (!getTreeNode()) {
        await new Promise<void>(resolve => {
          const finish = () => { observer.disconnect(); resolve(); };
          const observer = new this.ownerWindow.MutationObserver(() => { if (getTreeNode()) finish(); });
          this.cleanups.push(finish);
          observer.observe(root, { subtree: true, childList: true });
        });
      }
      const mainNode = this.active && getTreeNode();
      if (!mainNode) return;
      const minHeight = 200;
      const container = ztoolkit.UI.createElement(doc, "div", {
        id: this.libraryView && this.libraryView.tabID !== "zotero-pane" ? "graph-" + this.libraryView.tabID : "graph",
        styles: {
          width: "100%",
          minHeight: `${minHeight}px`,
          height: getPref(`graphView.height`),
          display: getPref(`graphView.enable`) ? "" : "none",
          backgroundColor: "transparent"
        }
      });
      spBuildGraphControls(this, container);
      const frame = this.frame = ztoolkit.UI.createElement(doc, "iframe", {
        namespace: "html"
      });
      // Set the iframe's inherited scheme before it loads to avoid a white flash.
      container.style.colorScheme = this.getTheme();
      container.append(frame);
      mainNode.append(container);
      this.container = container;
      const resizer = this.resizer = spElement(doc, "div");
      resizer.className = "sp-graph-resizer";
      container.insertBefore(resizer, frame);
      spMakeGraphResizable(this, container, resizer, minHeight);
      if (container.style.display !== "none") {
        await this.ensureRenderer();
        this.schedule(() => this.promptForCitationRelations(), 0);
      }
      if (this.active) {
        this.setTheme();
      }
    }
    ensureRenderer() {
      if (!this.active) return Promise.resolve();
      if (!this.rendererReady) {
        this.frame.setAttribute("src", `chrome://${config.addonRef}/content/dist/index.html`);
        this.rendererReady = this.initIFrame(this.frame).then(() => this.setTheme());
      }
      return this.rendererReady;
    }
    queueSelectionRefresh() {
      if (this.selectionTimer !== undefined || !this.active || this.container.style.display === "none") return;
      this.selectionTimer = this.schedule(async () => {
        this.selectionTimer = undefined;
        if (this.container.style.display === "none") return;
        this.syncGenealogyAuthors?.();
        if (this.mode !== "genealogy") await this.refreshGraphView(true);
      }, 0);
    }
    /** Zotero's item table takes every key pressed inside it as its own: digits toggle colored tags, Enter opens the
     *  selected items, arrows and letters move the selection. The graph sits inside that table, so only the table's
     *  handlers are kept from its keys; shortcuts on the document and window still receive them. */
    keepKeysFromItemTable(itemsView) {
      for (const handler of ["handleKeyDown", "handleKeyUp"]) {
        const original = itemsView[handler];
        this.cleanups.push(replaceOwnedProperty(itemsView, handler, event =>
          this.container.contains(event.target) ? false : original.call(itemsView, event)));
      }
      // The table only takes over its handlers when it renders.
      itemsView.forceUpdate();
    }
    async initIFrame(frame) {
      while (this.active && (!frame.contentWindow.renderer || !this.itemsView?.onSelect)) {
        await Zotero.Promise.delay(100);
      }
      if (!this.active) {
        return;
      }
      const renderer = this.renderer = frame.contentWindow.renderer;
      this.renderer.containerEl.style.height = "100%";
      const itemsView = this.itemsView!;
      this.keepKeysFromItemTable(itemsView);
      const { onSelect: selection, onRefresh: rows } = itemsView;
      const onSelect = this._onSelectHandler = () => this.queueSelectionRefresh();
      // With nothing selected, a quick search or tag filter changes the listed items without a select event.
      const onRefresh = () => { if (getPref("graphView.scope") === "all") this.queueSelectionRefresh(); };
      selection.addListener(onSelect);
      rows.addListener(onRefresh);
      this.cleanups.push(() => {
        selection.removeListener(onSelect);
        rows.removeListener(onRefresh);
        this._onSelectHandler = null;
      });
      const onNodeClick = (e, id, type) => {
        ztoolkit.log(e, id, type);
        if (type == "item") {
          if (e.ctrlKey || e.metaKey) {
            itemsView.selectItems(itemsView.getSelectedItems(true).concat([Number(id)]));
          } else {
            itemsView.selectItem(Number(id));
          }
        } else if (type == "person") {
          this.showGenealogyPerson?.(id);
        } else if (type == "tag") {
          const graph = this.graph;
          if (!graph) {
            return;
          }
          ztoolkit.log(id, graph.nodes);
          const ids = Object.keys(graph.nodes[id].links).filter(linkedId => {
            return graph.nodes[linkedId].type == "item";
          });
          itemsView.selectItems(ids.map(Number));
        }
      };
      renderer.onNodeClick = onNodeClick;
      renderer.onNodeHover = (_event, id) => {
        const node = this.graph?.nodes[id];
        if (!node || !this.tooltip) return;
        this.tooltip.textContent = node.fullLabel || [node.label || id, node.description].filter(Boolean).join("\n");
        this.tooltip.hidden = false;
      };
      renderer.onNodeUnhover = () => { if (this.tooltip) this.tooltip.hidden = true; };
      this.cleanups.push(() => { renderer.onNodeHover = null; renderer.onNodeUnhover = null; });
      this.cleanups.push(() => {
        if (renderer.onNodeClick === onNodeClick) {
          renderer.onNodeClick = null;
        }
      });
      const handleDoubleClick = () => {
        this.schedule(() => this.refreshGraphView(), 0);
      };
      frame.addEventListener("dblclick", handleDoubleClick);
      const observer = new this.ownerWindow.ResizeObserver(() => { if (this.active) renderer.onResize(); });
      observer.observe(frame);
      this.cleanups.push(() => {
        observer.disconnect();
        frame.removeEventListener("dblclick", handleDoubleClick);
      });
      await this.refreshGraphView();
    }
    async selectNode(id) {
      if (!this.active || !this.renderer) {
        return;
      }
      const node = this.renderer.nodes.find(candidate => Number(candidate.id) == id);
      this.renderer.highlightNode = node;
      if (!node) {
        return;
      }
      const f = this.ownerWindow.devicePixelRatio;
      const canvas = this.renderer.interactiveEl;
      const X = f * canvas.width / 2 - node.x * this.renderer.scale;
      const Y = f * canvas.height / 2 - node.y * this.renderer.scale;
      const panX = this.renderer.panX;
      const panY = this.renderer.panY;
      const duration = 500;
      const startTime = this.ownerWindow.performance!.now();
      const easeInOutQuad = t => t < 0.5 ? t * 2 * t : -1 + (4 - t * 2) * t;
      const animate = currentTime => {
        const elapsed = currentTime - startTime;
        let progress = Math.min(elapsed / duration, 1);
        progress = easeInOutQuad(progress);
        this.renderer.setPan(panX + (X - panX) * progress, panY + (Y - panY) * progress);
        this.renderer.changed();
        if (progress < 1) {
          this.requestFrame(animate);
        } else {
          this.renderer.setPan(X, Y);
          this.renderer.changed();
        }
      };
      this.requestFrame(animate);
      this.schedule(() => {
        this.renderer.highlightNode = undefined;
        this.renderer.changed();
      }, 1500);
    }
    fitGraph() {
      const renderer = this.renderer;
      if (!this.active || !renderer?.nodes.length) return;
      const nodes = renderer.nodes.filter(node => Number.isFinite(node.x) && Number.isFinite(node.y));
      if (!nodes.length) return;
      const ratio = this.ownerWindow.devicePixelRatio || 1;
      const minX = Math.min(...nodes.map(node => node.x)), maxX = Math.max(...nodes.map(node => node.x));
      const minY = Math.min(...nodes.map(node => node.y)), maxY = Math.max(...nodes.map(node => node.y));
      const scale = Math.max(0.1, Math.min(2 * ratio, renderer.width * ratio / (maxX - minX + 220), renderer.height * ratio / (maxY - minY + 160)));
      renderer.targetScale = scale; renderer.setScale(scale);
      renderer.setPan(renderer.width * ratio / 2 - (minX + maxX) / 2 * scale, renderer.height * ratio / 2 - (minY + maxY) / 2 * scale);
      renderer.changed();
    }
    setData(graph: GraphData) {
      if (!this.active || !this.renderer) return;
      this.graph = graph;
      const renderer = this.renderer;
      this.positions ||= new Map();
      for (const node of renderer.nodes) {
        if (Number.isFinite(node.x) && Number.isFinite(node.y)) this.positions.set(`${this.renderedContext}:${node.id}`, [node.x, node.y]);
      }
      while (this.positions.size > 2000) this.positions.delete(this.positions.keys().next().value);
      const positions = Object.fromEntries(Object.keys(graph.nodes || {}).flatMap(id => {
        const value = this.positions.get(`${graph.context}:${id}`); return value ? [[id, value]] : [];
      }));
      renderer.setData({ ...graph, positions });
      this.renderedContext = graph.context;
      renderer.setRenderOptions?.({ showArrow: ["citations", "note", "genealogy"].includes(this.mode) });
      const display = this.getItemDisplayText.bind(this);
      renderer.nodes.forEach(node => {
        const metadata = graph.nodes?.[node.id];
        if (metadata) {
          node.getDisplayText = () => metadata.label || (node.type === "item" ? display(Zotero.Items.get(Number(node.id))) : node.id);
        } else if (!node._getDisplayText) {
          node.getDisplayText = () => node.type === "item" ? display(Zotero.Items.get(Number(node.id))) : node.id;
        }
        node._getDisplayText ||= node.getDisplayText;
        if (node.text) node.text.text = node.getDisplayText();
      });
      if (this.tooltip) this.tooltip.hidden = true;
      if (this.status) {
        const nodes = Object.keys(graph.nodes || {}).length;
        const directed = ["citations", "note", "genealogy"].includes(this.mode);
        const edges = new Set(Object.entries(graph.nodes || {}).flatMap(([id, node]) => Object.keys(node.links).map(other =>
          JSON.stringify(directed ? [id, other] : [id, other].sort())))).size;
        const descriptions = {
          citations: getString("ui-citing-paper-cited-paper"),
          author: getString("ui-papers-sharing-an-author-name"),
          tag: getString("ui-papers-sharing-a-complete-tag"),
          note: getString("ui-note-linked-note")
        };
        let status = `${descriptions[this.mode] || ""} · ${getString("ui-graph-counts", { args: { nodes, links: edges } })}`;
        if (!this.mode) status = getString("ui-no-graph-views");
        if (this.mode === "citations" && !graph.citationDataAvailable) status = getString("ui-fetch-citations-to-build-graph");
        if (graph.noSelection) status = getString("ui-select-a-paper-or-choose-current-view");
        if (graph.yearFiltered) status += getString("ui-undated-items-excluded");
        if (this.mode === "genealogy") {
          status = graph.center || edges ? (graph.sourceMode === "manual" ? getString("ui-local") : "") + (graph.kind === "doctoral" ? getString("ui-doctoral-advisor-doctoral-student") : getString("ui-teacher-student-2")) + ` · ${getString("ui-genealogy-counts", { args: { people: nodes, relationships: edges } })}`
            : getString("ui-search-for-an-author-or-add-a-manual-relationship");
          if (graph.center && !edges) status += getString("ui-no-relationships-recorded");
          if (graph.truncated) status += getString("ui-limited-to-80-neighbours-click-a-person-to-explore");
        }
        this.status.textContent = status;
      }
      renderer.changed(); renderer.onResize();
    }
    schedule(callback, delay) {
      if (!this.active) {
        return undefined;
      }
      const timer = this.ownerWindow.setTimeout(() => {
        this.timers.delete(timer);
        if (!this.active) {
          return;
        }
        Promise.resolve().then(() => { if (this.active) return callback(); }).catch(error => {
          ztoolkit.log("Failed to run graph view task", error);
        });
      }, delay);
      this.timers.add(timer);
      return timer;
    }
    requestFrame(callback) {
      if (!this.active) {
        return undefined;
      }
      const frame = this.ownerWindow.requestAnimationFrame(timestamp => {
        this.animationFrames.delete(frame);
        if (this.active) {
          callback(timestamp);
        }
      });
      this.animationFrames.add(frame);
      return frame;
    }
  };
