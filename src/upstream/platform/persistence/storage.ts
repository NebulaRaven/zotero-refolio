import { setPref } from "../../utils/prefs.ts";
import { getPref } from "../../utils/prefs.ts";
import { replaceOwnedProperty } from "../../utils/ownedResource.ts";
import { getString } from "../../utils/locale.ts";

  export interface ReadingTimeEntry {
    item: Zotero.Item;
    record: { page: number; data: Record<number, number> };
  }
  type ReadingTimeUpdate = (stored: ReadingTimeEntry["record"] | undefined) => ReadingTimeEntry["record"];
  type ReadingTimeMode = "live" | "collected";
  type WriteMode = ReadingTimeMode | "import";

  // Other fields and the note title still belong to the original row. A group ID,
  // unlike a local library ID, also identifies the group on another synced device.
  function storageField(item: { libraryID?: number }, key: string): string {
    if (key !== "readingTime" || !item.libraryID) return key;
    if (item.libraryID === Zotero.Libraries.userLibraryID) return "readingTime:user";
    const library = Zotero.Libraries.get(item.libraryID);
    if (library && library.libraryType === "group" && library.libraryTypeID) return `readingTime:group:${library.libraryTypeID}`;
    return `readingTime:library:${item.libraryID}`;
  }

  function existingField(row: Record<string, unknown>, item: Zotero.Item, key: string, field = storageField(item, key)): string {
    if (field === key || Object.hasOwn(row, field) || !Object.hasOwn(row, key)) return field;
    // Unscoped time can only be attributed once, and only if the key has one owner.
    // Leave the original intact even when a collision makes its origin unknowable.
    if (Object.keys(row).some(name => name.startsWith("readingTime:"))
        || !Zotero.Items.getIDFromLibraryAndKey(item.libraryID, item.key)) return field;
    // Keep collisions local to this profile. Deleting a duplicate later cannot prove who owned the old time.
    const collision = `readingProgress.ambiguousLegacy.${item.key}`;
    if (getPref(collision) === true) return field;
    const ambiguous = Zotero.Libraries.getAll().some(library =>
      library.libraryID !== item.libraryID && Zotero.Items.getIDFromLibraryAndKey(library.libraryID, item.key));
    if (ambiguous) setPref(collision, true);
    return ambiguous ? field : key;
  }

  function isStorageObject(value: unknown): value is Record<string, unknown> {
    return !!value && typeof value === "object" && !Array.isArray(value);
  }

  export var READING_PROGRESS_RECORDING_PREF = "readingProgress.recordingEnabled";
  export function isReadingProgressRecordingEnabled(readPreference = getPref) {
    return readPreference(READING_PROGRESS_RECORDING_PREF) !== false;
  }
  export function shouldPersistStorageKey(key, readPreference = getPref) {
    return key !== "readingTime" || isReadingProgressRecordingEnabled(readPreference);
  }
  export class LocalStorage {
    declare disposed: boolean;
    declare writeVersion: number;
    declare lock: any;
    declare filename: any;
    declare cache: Record<string, any>;
    declare writeTimer: number | undefined;
    declare writePromise: Promise<void> | undefined;
    declare batchDone: Promise<void> | undefined;
    declare loadError: Error | undefined;

    constructor(filename) {
      this.disposed = false;
      this.writeVersion = 0;
      this.lock = Zotero.Promise.defer();
      this.init(filename);
    }
    async init(filename) {
      this.cache = {};
      let errorKey = "ui-error-storage-read";
      try {
        this.filename = PathUtils.isAbsolute(filename) ? filename : PathUtils.joinRelative(Zotero.DataDirectory.dir, `${filename}.json`);
        if (!await IOUtils.exists(this.filename)) return;
        const rawString = await Zotero.File.getContentsAsync(this.filename);
        errorKey = "ui-error-storage-invalid";
        const loaded = JSON.parse(rawString as string);
        if (!isStorageObject(loaded)) throw new Error("Invalid Refolio storage structure");
        // Earlier versions saved an empty entry for every item and journal they were only asked about.
        for (const [key, entry] of Object.entries(loaded)) {
          if (!isStorageObject(entry)) throw new Error("Invalid Refolio storage entry");
          if (!Object.keys(entry).length) delete loaded[key];
        }
        this.cache = loaded;
      } catch (error) {
        const message = getString(errorKey, { args: { file: this.filename || filename } });
        this.loadError = new Error(message, { cause: error });
        ztoolkit.log("Refolio storage is read-only", error);
        window.alert(message);
      } finally {
        this.lock.resolve();
      }
    }
    get(item, key) {
      if (this.disposed || this.cache == undefined) {
        window.console.log("cache is undefined");
        return;
      }
      const row = this.cache[item.key];
      return row?.[existingField(row, item, key)];
    }
    set(item, key, value) {
      return this.updateValue(item, key, () => value);
    }
    updateReadingTime(item: Zotero.Item, update: ReadingTimeUpdate, mode: ReadingTimeMode = "live") {
      return this.updateValue(item, "readingTime", update, mode);
    }
    private async updateValue(item, key, update: (stored: any) => unknown, mode: ReadingTimeMode = "live") {
      if (this.disposed || mode === "live" && !shouldPersistStorageKey(key)) {
        return;
      }
      await this.lock.promise;
      while (this.batchDone) await this.batchDone;
      if (this.disposed || mode === "live" && !shouldPersistStorageKey(key)) {
        return;
      }
      if (this.loadError) throw this.loadError;
      const row = this.cache[item.key] ??= {};
      const field = storageField(item, key);
      row[field] = update(row[existingField(row, item, key, field)]);
      this.writeVersion += 1;
      if (this.writeTimer !== undefined) {
        window.clearTimeout(this.writeTimer);
      }
      this.writeTimer = window.setTimeout(() => {
        this.writeTimer = undefined;
        this.flush().catch(error => ztoolkit.log("Failed to persist Refolio storage", error));
      }, 0);
    }
    // Stage edits separately so a failed write cannot leak into a later timer, flush or shutdown.
    // Copy only the affected rows. Readers keep seeing the previous values until the write succeeds.
    async setAndFlush(entries: Array<{ item: { key: string; libraryID?: number }; key: string; value: unknown }>): Promise<void> {
      if (!entries.length) return;
      await this.lock.promise;
      while (this.batchDone || this.writePromise) await (this.batchDone ?? this.writePromise);
      if (this.loadError) throw this.loadError;
      if (this.disposed) throw new Error("Storage is disposed");
      const rows = new Map<string, Record<string, unknown>>();
      for (const { item, key, value } of entries) {
        if (!shouldPersistStorageKey(key)) continue;
        const row = rows.get(item.key) ?? { ...this.cache[item.key] };
        const field = storageField(item, key);
        if (value === undefined) delete row[field];
        else row[field] = value;
        rows.set(item.key, row);
      }
      if (rows.size) await this.commitRows(rows);
    }
    private async commitRows(rows: Map<string, Record<string, unknown>>) {
      const next = { ...this.cache, ...Object.fromEntries(rows) };
      for (const [key, row] of rows) if (!Object.keys(row).length) delete next[key];
      const write = (async () => {
        await Zotero.File.putContentsAsync(this.filename, JSON.stringify(next));
        this.cache = next;
        this.writeVersion = 0;
      })();
      // Only the initiating caller gets the error. Later unrelated writes must still run.
      this.batchDone = Promise.allSettled([write]).then(() => { this.batchDone = undefined; });
      await write;
    }
    // A requested import is independent of the timer preference. Save the batch once, without
    // replacing any reading record created before or during the lookup of legacy notes.
    async importReadingTime(entries: ReadingTimeEntry[]) {
      await this.lock.promise;
      while (this.batchDone || this.writePromise) await (this.batchDone ?? this.writePromise);
      if (this.loadError) throw this.loadError;
      if (this.disposed) throw new Error("Storage is disposed");
      const imported: ReadingTimeEntry[] = [];
      const rows = new Map<string, Record<string, unknown>>();
      for (const entry of entries) {
        const key = entry.item.key;
        const row = rows.get(key) ?? this.cache[key] ?? {};
        const field = storageField(entry.item, "readingTime");
        if (Object.hasOwn(row, existingField(row, entry.item, "readingTime", field))) continue;
        rows.set(key, { ...row, [field]: entry.record });
        imported.push(entry);
      }
      if (imported.length) {
        try {
          await this.commitRows(rows);
        } catch (error) {
          ztoolkit.log("Could not save imported reading time", error);
          return { imported: [], failed: imported.length };
        }
      }
      return { imported, failed: 0 };
    }
    async dispose() {
      if (this.disposed) {
        return;
      }
      await this.lock.promise;
      if (this.disposed) {
        return;
      }
      this.disposed = true;
      if (this.writeTimer !== undefined) {
        window.clearTimeout(this.writeTimer);
        this.writeTimer = undefined;
      }
      await this.flush(true);
      this.cache = {};
    }
    flush(force = false): Promise<void> {
      if (this.loadError) return Promise.resolve();
      if (this.batchDone) return this.batchDone.then(() => this.flush(force));
      if (this.writePromise) return this.writePromise;
      if (!force && this.disposed || this.writeVersion === 0) {
        return Promise.resolve();
      }
      this.writePromise = (async () => {
        while (this.writeVersion !== 0) {
          const version = this.writeVersion;
          await Zotero.File.putContentsAsync(this.filename, JSON.stringify(this.cache));
          if (this.writeVersion === version) this.writeVersion = 0;
        }
      })().finally(() => { this.writePromise = undefined; });
      return this.writePromise;
    }
  };
  export class AddonItem {
    declare title: string;
    declare prefKey: string;
    declare noteIndex: { parent: any; count: number; idSum: number; titles: Map<string, any>; titlesByLength: [string, any][]; } | undefined;
    declare noteIndexChecked: boolean;
    declare pendingWrites: Map<any, any>;
    declare hiddenNotesUsers: number;
    declare disposed: boolean;
    declare item: Zotero.Item;
    declare restoreSearch: (() => void) | undefined;
    declare searchPatchState: { active: boolean; } | undefined;

    constructor() {
      this.title = "Addon Item";
      this.prefKey = "Zotero.AddonItem.key";
      this.pendingWrites = new Map();
      this.hiddenNotesUsers = 0;
      this.disposed = false;
    }
    get isDisposed() {
      return this.disposed;
    }
    /**
     * 初始化插件所依赖条目
     * @returns
     */
    async init() {
      if (this.disposed) {
        return;
      }
      ztoolkit.log("******\n\n");
      ztoolkit.log(`${this.title} init is called`);
      let item;
      const addonItemKey = Zotero.Prefs.get(this.prefKey);
      if (addonItemKey) {
        item = await Zotero.Items.getByLibraryAndKeyAsync(1, String(addonItemKey));
        if (this.disposed) {
          return;
        }
        if (item) {
          this.item = item;
          ztoolkit.log("From prefKey");
          return;
        }
      }
      const s = new Zotero.Search();
      s.addCondition("title", "is", this.title);
      const ids = await s.search();
      if (this.disposed) {
        return;
      }
      const items = await Zotero.Items.getAsync(ids);
      if (this.disposed) {
        return;
      }
      ztoolkit.log(items);
      if (ids.length) {
        item = items[0];
        ztoolkit.log("From local");
      } else {
        item = new Zotero.Item("computerProgram");
        item.setField("title", this.title);
        await item.saveTx({
          skipSelect: true
        });
        if (this.disposed) {
          try {
            await item.eraseTx();
          } catch (error) {
            ztoolkit.log("Failed to remove a late add-on item", error);
          }
          return;
        }
        ztoolkit.log("From new");
      }
      Zotero.Prefs.set(this.prefKey, item.key);
      this.item = item;
    }
    /**
     * @param item 哪个item的数据
     * @param key 数据key
     * @param data 数据
     */
    async set(item, key, data) {
      if (this.disposed || !shouldPersistStorageKey(key)) {
        return;
      }
      await this.enqueueWrite(item, key, () => data, "live");
    }
    async updateReadingTime(item: Zotero.Item, update: ReadingTimeUpdate, mode: ReadingTimeMode = "live") {
      if (this.disposed || mode === "live" && !shouldPersistStorageKey("readingTime")) return;
      await this.enqueueWrite(item, "readingTime", update, mode);
    }
    async importReadingTime(entries: ReadingTimeEntry[]) {
      const imported: ReadingTimeEntry[] = [];
      let failed = 0;
      for (const entry of entries) {
        try {
          if (this.disposed) throw new Error("Storage is disposed");
          if (await this.enqueueWrite(entry.item, "readingTime", () => entry.record, "import")) imported.push(entry);
        } catch (error) {
          ztoolkit.log("Could not import reading time into a note", error);
          failed++;
        }
      }
      return { imported, failed };
    }
    private async enqueueWrite(item, key, update: (stored: any) => unknown, mode: WriteMode) {
      this.pendingWrites ??= new Map();
      const previous = this.pendingWrites.get(item.key) ?? Promise.resolve();
      const write = previous.catch(() => {}).then(() => this.setNow(item, key, update, mode));
      this.pendingWrites.set(item.key, write);
      try {
        return await write;
      } finally {
        if (this.pendingWrites.get(item.key) === write) {
          this.pendingWrites.delete(item.key);
        }
      }
    }
    // set() accepts writes only before dispose, and dispose waits for them, so an accepted write always completes:
    // the reading time saved when the recorder stops may be the only copy of the last minutes read.
    private async setNow(item, key, update: (stored: any) => unknown, mode: WriteMode) {
      if (mode === "live" && !shouldPersistStorageKey(key)) {
        return false;
      }
      // Scanning once more before creating a note keeps a missed change from giving a key a second note.
      let noteItem = this.getNoteItem(item) ?? this.getNoteItem(item, true);
      const noteData = noteItem ? this.getNoteData(noteItem, true) : {};
      const field = storageField(item, key);
      const previous = existingField(noteData, item, key, field);
      if (mode === "import" && Object.hasOwn(noteData, previous)) return false;
      noteData[field] = update(noteData[previous]);
      const updated = `${item.key}\n${JSON.stringify(noteData)}`;
      if (!noteItem) {
        noteItem = await this.createNoteItem(updated);
        this.indexCreatedNote(item.key, noteItem);
        return true;
      }
      const original = noteItem.note;
      noteItem.setNote(updated);
      try {
        if (await noteItem.saveTx({ skipSelect: true }) === false && key === "readingTime" && updated !== original) {
          throw new Error("Zotero did not update the storage note");
        }
      } catch (error) {
        if (noteItem.note === updated) noteItem.setNote(original);
        throw error;
      }
      return true;
    }
    /**
     * @param item
     * @param key
     */
    get(item, key) {
      if (this.disposed || !item) {
        return;
      }
      let noteItem;
      try {
        noteItem = this.getNoteItem(item);
      } catch {}
      if (noteItem) {
        const data = this.getNoteData(noteItem);
        return data[existingField(data, item, key)];
      }
    }
    /**
     * 获取笔记记录的数据
     * @param noteItem
     * @returns
     */
    getNoteData(noteItem, writing = false) {
      try {
        const text = noteItem.note.replace(/<.+?>/g, "");
        const data = JSON.parse(text.slice(text.indexOf("{")));
        if (!isStorageObject(data)) throw new Error("Invalid Refolio note");
        return data;
      } catch (error) {
        if (writing) throw error;
        return {};
      }
    }
    /**
     * 创建一个空白笔记
     * @returns
     */
    async createNoteItem(note) {
      const noteItem = new Zotero.Item("note");
      noteItem.parentID = this.item.id;
      if (note !== undefined) {
        noteItem.setNote(note);
      }
      if (await noteItem.saveTx({ skipSelect: true }) === false) {
        throw new Error("Zotero did not create the storage note");
      }
      return noteItem;
    }
    /**
     * item对应的笔记，根据item.key == noteItem._displayTitle寻找
     * @param item
     * @param rescan Scan the notes again instead of trusting the index
     * @returns
     */
    getNoteItem(item, rescan = false) {
      if (!item) {
        return;
      }
      const key = item.key;
      const noteItem = this.findIndexedNote(rescan ? this.indexNotes(this.item.getNotes()) : this.getNoteIndex(), key);
      // Editing a note in place, or trashing it, changes neither the note count nor the IDs, so check the find.
      if (noteItem && !(noteItem.deleted || noteItem.parentID !== this.item.id || !(noteItem._displayTitle ?? "").includes(key))) {
        return noteItem;
      }
      return noteItem && this.findIndexedNote(this.indexNotes(this.item.getNotes()), key);
    }
    findIndexedNote(index, key) {
      const noteItem = index.titles.get(key);
      if (noteItem) {
        return noteItem;
      }
      // As in the linear search this replaces, a title that only contains the key matches too. Longest
      // titles come first; one no longer than the key contains it only by being equal to it.
      for (const [title, titledNote] of index.titlesByLength) {
        if (title.length <= key.length) {
          break;
        }
        if (title.includes(key)) {
          return titledNote;
        }
      }
    }
    getNoteIndex() {
      // Sorting a column asks for every row in one go; check the note list once per pass rather than once per row.
      if (this.noteIndexChecked && this.noteIndex?.parent === this.item) {
        return this.noteIndex;
      }
      this.noteIndexChecked = true;
      Promise.resolve().then(() => {
        this.noteIndexChecked = false;
      });
      const ids = this.item.getNotes();
      const idSum = ids.reduce((sum, id) => sum + id, 0);
      const index = this.noteIndex;
      // Sync adds, trashes and erases notes behind our back. New items get higher IDs than all existing
      // ones, so a note replacing another changes the ID sum even when the count stays the same.
      if (index?.parent === this.item && index.count === ids.length && index.idSum === idSum) {
        return index;
      }
      return this.indexNotes(ids, idSum);
    }
    indexNotes(ids, idSum = ids.reduce((sum, id) => sum + id, 0)) {
      const titles = new Map();
      const titlesByLength: [string, any][] = [];
      for (const id of ids) {
        const noteItem = Zotero.Items.get(id);
        if (!noteItem) {
          continue;
        }
        const title = noteItem._displayTitle ?? "";
        // Of two notes with the same title, the first in getNotes() order wins, as before.
        if (!titles.has(title)) {
          titles.set(title, noteItem);
        }
        titlesByLength.push([title, noteItem]);
      }
      titlesByLength.sort((a, b) => b[0].length - a[0].length);
      return this.noteIndex = { parent: this.item, count: ids.length, idSum, titles, titlesByLength };
    }
    indexCreatedNote(key, noteItem) {
      const index = this.noteIndex;
      // Counting our own note keeps it from looking like a sync change; an index rebuilt while the note
      // was being saved already has it.
      if (index?.parent !== this.item || index.titles.get(key) === noteItem) {
        return;
      }
      index.titles.set(key, noteItem);
      index.count += 1;
      index.idSum += noteItem.id;
    }
    hiddenNotes() {
      if (this.disposed) {
        return () => true;
      }
      this.hiddenNotesUsers += 1;
      if (!this.restoreSearch) {
        this.installHiddenNotesPatch();
      }
      let retained = true;
      return () => {
        if (!retained) {
          return this.hiddenNotesUsers === 0;
        }
        retained = false;
        this.hiddenNotesUsers = Math.max(0, this.hiddenNotesUsers - 1);
        if (this.hiddenNotesUsers > 0) {
          return false;
        }
        if (this.searchPatchState) {
          this.searchPatchState.active = false;
        }
        this.restoreSearch?.();
        this.restoreSearch = undefined;
        this.searchPatchState = undefined;
        return true;
      };
    }
    async dispose() {
      if (this.disposed) {
        return;
      }
      this.disposed = true;
      this.hiddenNotesUsers = 0;
      if (this.searchPatchState) {
        this.searchPatchState.active = false;
      }
      this.restoreSearch?.();
      this.restoreSearch = undefined;
      this.searchPatchState = undefined;
      await Promise.allSettled([...(this.pendingWrites?.values() ?? [])]);
      this.pendingWrites?.clear();
      this.noteIndex = undefined;
    }
    installHiddenNotesPatch() {
      const excludeKey = this.item.key;
      // The wrapper forwards whichever asTempTable it gets, so search() is typed as its implementation (ids, or a temp
      // table name for asTempTable) rather than as the overloads that accept only a literal false or true.
      const search = Zotero.Search.prototype.search as (this: Zotero.Search, asTempTable?: boolean) => Promise<number[] | string>;
      const itemTitle = this.title;
      const patchState = this.searchPatchState = {
        active: true
      };
      const wrappedSearch = async function (this: Zotero.Search, asTempTable) {
        const result = await search.call(this, asTempTable);
        if (typeof result === "string") {
          return result;
        }
        const ids = result;
        if (!patchState.active) {
          return ids;
        }
        return ids.filter(id => {
          let parentID;
          try {
            const item = Zotero.Items.get(id);
            parentID = item ? item.parentID : undefined;
          } catch {
            return true;
          }
          if (!parentID) {
            return true;
          }
          const parentItem = Zotero.Items.get(parentID);
          if (!parentItem) {
            return true;
          }
          return parentItem.key != excludeKey && parentItem.getField("title") != itemTitle;
        });
      };
      this.restoreSearch = replaceOwnedProperty(Zotero.Search.prototype, "search", wrappedSearch);
    }
  };
  export async function initStorage() {
    let storage;
    let releaseHiddenNotes;
    const storageIn = getPref(`storage.in`) || "note";
    const filename = getPref(`storage.filename`);
    if (storageIn == "file" && filename) {
      storage = new LocalStorage(getPref(`storage.filename`));
      await storage.lock.promise;
    } else {
      setPref(`storage.in`, "note");
      const existingAddonItem = Zotero._AddonItemGlobal;
      if (!(existingAddonItem instanceof AddonItem) || existingAddonItem.isDisposed) {
        const replacement = new AddonItem();
        if (existingAddonItem?.item) {
          replacement.item = existingAddonItem.item;
        }
        Zotero._AddonItemGlobal = replacement;
      }
      // Either the existing add-on item is still usable or the block above stored a replacement.
      const addonItem = Zotero._AddonItemGlobal!;
      if (!addonItem.item) {
        await addonItem.init();
      }
      storage = addonItem;
      releaseHiddenNotes = addonItem.hiddenNotes();
    }
    addon.api.storage = storage;
    let active = true;
    return async () => {
      if (!active) {
        return;
      }
      active = false;
      if (storage instanceof LocalStorage) {
        await storage.dispose();
        if (addon.api.storage === storage) {
          delete addon.api.storage;
        }
        return;
      }
      const isLastUser = releaseHiddenNotes?.() ?? true;
      if (!isLastUser) {
        return;
      }
      await storage.dispose();
      if (Zotero._AddonItemGlobal === storage) {
        Zotero._AddonItemGlobal = undefined;
      }
      if (addon.api.storage === storage) {
        delete addon.api.storage;
      }
    };
  }
