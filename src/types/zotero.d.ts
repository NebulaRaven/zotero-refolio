import type { Addon } from '../upstream/addon.ts';
import type { AddonItem } from '../upstream/platform/persistence/storage.ts';

// Internal host APIs and optional integrations used by the Zotero 10 adapters.
declare global {
  namespace Zotero {
    let StylePersonal: Addon;
    let _AddonItemGlobal: AddonItem | undefined;
    // zotero-types declares getChildren() as returning one Collection or Feed; collectionTreeRow.js returns the child collections or feeds.
    const CollectionTreeRow: { prototype: Omit<CollectionTreeRow, "getChildren"> & { getChildren(): Collection[] | Feed[] | undefined } };
    // Zotero 10 only; Zotero 11 defines TagSelectorContainer on each main window instead.
    const TagSelector: { init(container: Element, options: { container: string; onSelection: (data: unknown) => Promise<void> }): Promise<_ZoteroTypes.RefolioTagSelector> };
    const BetterNotes: { data: { workspace: { mainId: string } } } | undefined;
    const PDFTranslate: { api: { translate(text: string, options: { pluginID: string; langto?: string }): Promise<{ status: string; result: string }> } } | undefined;
    const FullText: { getPages(id: number): Promise<{ total: number } | undefined> };
    const Fulltext: { indexItems(ids: number[]): Promise<void> };
    const Relations: { readonly replacedItemPredicate: "dc:replaces" };
    // Zotero.logError() logs err.message, or err.toString() for values without one, so catch blocks can pass their
    // unknown error; like the original Error signature, it still throws for null or undefined.
    function logError(err: unknown): void;
    interface Item { _displayTitle: string; }
    interface CollectionTreeRow {
      isFeeds(): boolean;
      getItems(options?: { unfiltered?: boolean }): Promise<Item[]>;
    }
  }
  namespace _ZoteroTypes {
    interface RefolioTagSelector {
      selectedTags: Set<string>;
      collectionTreeRows: Zotero.CollectionTreeRow[];
      contextTag: { tag: string };
      searchBoxRef: { current: { value: string; focus(): void; handleClear(): void } };
      destroy(): void;
      uninit(): void;
      onItemViewChanged(data: unknown): Promise<void>;
      setState(state: Record<string, unknown>): void;
      getTagsAndScope(): Promise<{ tags: Array<{ tag: string }>; [key: string]: unknown }>;
    }
    interface ReaderInstance<T extends keyof Reader.ViewTypeMap = 'pdf' | 'epub' | 'snapshot'> { currentPDFStyle?: string; }
    interface ItemTree {
      /** The rows selected in the collection tree whose items the list shows. */
      readonly collectionTreeRows?: Zotero.CollectionTreeRow[];
      getRow(index: number): TreeRow & { ref: Zotero.Item };
      getRowIndexByID(id: number): number | false;
    }
    namespace Tags { interface TagJson { color?: string; position?: number; } }
    // Zotero 11 opens the tab in this window; Zotero 10 has a single window with tabs and ignores it.
    namespace Reader { interface OpenOptions { window?: Window; } }
    interface DB {
      // With onRow, db.js passes each mozIStorageRow and a cancel function to the callback and resolves to undefined.
      queryAsync(sql: string, params: DB.QueryParams | undefined, options: { inBackup?: boolean; noParseParams?: boolean; noCache?: boolean; onRow: (row: mozIStorageRow, cancel: () => void) => void }): Promise<undefined>;
    }
    interface Zotero_Tabs { _history: Array<Array<{ data?: { itemID?: number } }>>; }
    interface Tags {
      removeFromLibrary(libraryID: number, tagIDs: number[], onProgress?: Function, types?: number[]): Promise<void>;
      setColor(libraryID: number, name: string, color: string, position?: number): Promise<void>;
    }
    // The item-tree render patch adds the drawn row's item to the plugin's own columns.
    namespace ItemTreeManager { interface ItemTreeColumnOptions { item?: Zotero.Item; selected?: boolean; } }
    interface ItemTreeManager {
      _columnManager: { _optionsCache: Record<string, { label?: string; dataProvider(item: Zotero.Item, key: string): string; renderCell(index: number, data: string, column: { dataKey: string; className: string; item?: Zotero.Item }, first: boolean, doc: Document): HTMLElement }> };
    }
  }
  interface Window {
    TagSelectorContainer?: { init(container: Element, options: { container: Element; onSelection: (data: unknown) => Promise<void> }): Promise<_ZoteroTypes.RefolioTagSelector> };
  }
  interface nsIPromptService {
    // nsIPromptService.idl takes wstring titles, and a null title leaves that button or checkbox out; the generated types only accept strings.
    confirmEx(aParent: mozIDOMWindowProxy, aDialogTitle: string, aText: string, aButtonFlags: u32, aButton0Title: string | null, aButton1Title: string | null, aButton2Title: string | null, aCheckMsg: string | null, aCheckState: InOutParam<boolean>): i32;
  }
}
