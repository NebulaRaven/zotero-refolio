// The Zotero 10 typings predate the per-tab library views in Zotero 11.
declare namespace _ZoteroTypes {
  interface LibraryView extends HTMLElement {
    readonly tabID: string;
    readonly loaded: boolean;
    readonly itemsView: ItemTree & Pick<ZoteroPane, 'getSortedItems' | 'getSelectedItems'>;
    readonly collectionsView: CollectionTree;
    readonly tagSelector: ZoteroPane['tagSelector'];
    getCollectionTreeRows(): Zotero.CollectionTreeRow[];
    getElement(id: string): HTMLElement | null;
    toggleTagSelector(): Promise<void>;
    selectItems(ids: number[]): Promise<unknown>;
  }
  interface ZoteroPane {
    readonly libraryView?: LibraryView | null;
    readonly libraryViews?: LibraryView[];
  }
  interface Zotero_Tabs {
    readonly selectedIsLibrary?: boolean;
  }
}
