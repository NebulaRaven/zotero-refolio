import { getPref } from "../../utils/prefs.ts";
import { isReadingProgressRecordingEnabled, type ReadingTimeEntry } from "../../platform/persistence/storage.ts";
import { registerNotify } from "../../platform/zotero/notifier.ts";
  function readingItemKey(item: Zotero.Item) {
    return `${item.libraryID}/${item.key}`;
  }

  function addReadingTime(original: ReadingTimeEntry["record"] | undefined, elapsed: ReadingTimeEntry["record"]) {
    const data = { ...original?.data };
    for (const [page, seconds] of Object.entries(elapsed.data)) {
      data[page] = (data[page] ?? 0) + seconds;
    }
    return { page: Math.max(original?.page ?? 0, elapsed.page), data };
  }

  // Reading time is kept in memory and saved at most this often, in seconds, while one item stays open.
  // With note storage every save is a database transaction, a notifier event and a sync upload, with
  // file storage a rewrite of the whole file; a crash loses at most this much reading time.
  export var READING_TIME_SAVE_INTERVAL = 120;
  export class Record {
    declare maxHangTime: number;
    declare isActivated: boolean;
    declare destroyed: boolean;
    declare hangCount: number;
    declare lastLocation: { pageIndex: number; left: number; top: number; scale: number; readingModeTop?: number; };
    declare recordInterval: any;
    declare boundActivate: any;
    declare boundDeactivate: any;
    declare intervalID: number | undefined;
    declare unregisterTabs: (() => void) | undefined;
    private lastAttachment?: Zotero.Item;
    private recording = false;
    private generation = 0;
    // Keep only seconds contributed by this window. Other windows can advance the saved total.
    private unsaved = new Map<string, ReadingTimeEntry>();
    private saving = new Set<Promise<boolean>>();
    private lastSave = Date.now();

    private owner: Window;
    constructor(owner = window) {
      this.owner = owner;
      // s
      this.maxHangTime = 60;
      // 状态标记
      this.isActivated = true;
      this.destroyed = false;
      this.hangCount = 0;
      // 上一次阅读的位置缓存
      this.lastLocation = {
        pageIndex: -1,
        left: -1,
        top: -1,
        scale: -1
      };
      this.recordInterval = getPref("recordInterval") || 20;
      this.boundActivate = this.handleActivate.bind(this);
      this.boundDeactivate = this.handleDeactivate.bind(this);
      this.init();
    }
    init() {
      if (this.recordInterval <= 0) {
        return;
      }
      if (!this.owner.document?.hasFocus || this.owner.document.hasFocus()) this.handleActivate();
      this.owner.addEventListener("activate", this.boundActivate, true);
      this.owner.addEventListener("deactivate", this.boundDeactivate, true);
      this.owner.addEventListener("close", this.boundDeactivate, true);
      // The item a reader tab showed is saved as soon as the user moves to another tab, not at the next tick.
      this.unregisterTabs = registerNotify(["tab"], event => event === "select" ? this.saveReadingTime(this.getItemKey()) : undefined);
    }
    /**
     * 销毁方法：在插件卸载或重载时必须调用
     */
    destroy() {
      if (this.destroyed) {
        return;
      }
      this.destroyed = true;
      const saved = this.stopTimer();
      this.owner.removeEventListener("activate", this.boundActivate, true);
      this.owner.removeEventListener("deactivate", this.boundDeactivate, true);
      this.owner.removeEventListener("close", this.boundDeactivate, true);
      this.unregisterTabs?.();
      return saved;
    }
    // ==== 核心逻辑：定时器管理 ====
    startTimer() {
      if (this.destroyed || this.intervalID !== undefined) {
        return;
      }
      this.isActivated = true;
      this.intervalID = this.owner.setInterval(async () => {
        if (this.recording) return;
        this.recording = true;
        try {
          await this.listeningReader();
          await this.saveReadingTimeIfDue();
        } catch (error) {
          ztoolkit.log("Reading progress recording failed", error);
        } finally { this.recording = false; }
      }, this.recordInterval * 1000);
    }
    stopTimer() {
      this.generation++;
      if (this.intervalID !== undefined) {
        this.owner.clearInterval(this.intervalID);
        this.intervalID = undefined;
      }
      this.isActivated = false;
      this.hangCount = 0;
      return this.saveReadingTime();
    }
    handleActivate() {
      this.startTimer();
    }
    handleDeactivate() {
      return this.stopTimer();
    }
    // ==== 业务逻辑：记录阅读时间 ====
    async listeningReader() {
      if (this.destroyed || !this.isActivated || !isReadingProgressRecordingEnabled()) {
        return;
      }
      const generation = this.generation;
      const reader = this.getReader();
      await reader?._initPromise;
      if (this.destroyed || !this.isActivated || generation !== this.generation || !reader || reader !== this.getReader()) {
        return;
      }
      const item = reader._item.parentItem;
      if (this.destroyed || !this.isActivated || !item) {
        return;
      }
      const internal = reader._internalReader;
      const view = internal?._lastView as _ZoteroTypes.Reader.PDFView | undefined;
      // Reading Mode puts a view of its own over the PDF view and turns that to the page being read.
      const inReadingMode = !!view && !view._iframeWindow?.PDFViewerApplication;
      const pdfView = (inReadingMode ? internal._lastViewPrimary ? internal._primaryView : internal._secondaryView : view) as _ZoteroTypes.Reader.PDFView | undefined;
      const pdf = pdfView?._iframeWindow?.PDFViewerApplication;
      const currentLocation = pdf?.pdfViewer?._location;
      if (!pdf || !currentLocation) {
        return;
      }
      const pageIndex = currentLocation.pageNumber;
      const readingModeTop = inReadingMode ? view._iframeWindow?.scrollY : undefined;
      const isSamePosition = this.lastAttachment === reader._item && readingModeTop === this.lastLocation.readingModeTop
        && pageIndex === this.lastLocation.pageIndex && currentLocation.left === this.lastLocation.left && currentLocation.top === this.lastLocation.top && currentLocation.scale === this.lastLocation.scale;
      if (isSamePosition) {
        this.hangCount++;
      } else {
        this.lastAttachment = reader._item;
        this.lastLocation = {
          pageIndex,
          left: currentLocation.left,
          top: currentLocation.top,
          scale: currentLocation.scale,
          readingModeTop
        };
        this.hangCount = 0;
      }
      if (this.hangCount * this.recordInterval > this.maxHangTime) {
        return;
      }
      if (!isReadingProgressRecordingEnabled()) return;
      const key = readingItemKey(item);
      const record: ReadingTimeEntry["record"] = this.unsaved.get(key)?.record ?? { page: pdf.pagesCount, data: {} };
      record.data[pageIndex - 1] = (record.data[pageIndex - 1] ?? 0) + this.recordInterval;
      this.unsaved.set(key, { item, record });
    }
    saveReadingTimeIfDue() {
      if (this.destroyed || !this.isActivated || !this.unsaved.size) {
        return;
      }
      // Time read in an item the reader has left is saved at once, the open item's once the interval is up.
      const due = !isReadingProgressRecordingEnabled() || Date.now() - this.lastSave >= READING_TIME_SAVE_INTERVAL * 1000;
      return this.saveReadingTime(due ? undefined : this.getItemKey());
    }
    async saveReadingTime(skipKey?: string) {
      const storage = addon.api.storage;
      const entries = [...this.unsaved].filter(([key]) => key !== skipKey);
      if (!storage) return !entries.length;
      if (!entries.length && skipKey !== undefined) return true;
      if (entries.length) this.lastSave = Date.now();
      for (const [key, { item, record }] of entries) {
        this.unsaved.delete(key);
        // The preference gates collection, including after reader initialization. A later
        // preference change must not discard seconds collected while it was enabled.
        const write = storage.updateReadingTime(item, stored => addReadingTime(stored, record), "collected").then(() => true).catch(error => {
          this.unsaved.set(key, { item, record: addReadingTime(this.unsaved.get(key)?.record, record) });
          ztoolkit.log("Failed to save reading time", error);
          return false;
        }).finally(() => {
          this.saving.delete(write);
        });
        this.saving.add(write);
      }
      // Import and shutdown must also wait for a save already started by window deactivation.
      return (await Promise.all(this.saving)).every(Boolean);
    }
    // ==== 辅助方法 ====
    getReader() {
      return Zotero.Reader.getByTabID((this.owner.Zotero_Tabs ?? Zotero_Tabs).selectedID);
    }
    getItemKey() {
      const item = this.getReader()?._item.parentItem;
      return item ? readingItemKey(item) : undefined;
    }
  };

