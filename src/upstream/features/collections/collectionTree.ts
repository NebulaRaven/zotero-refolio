import { getString } from "../../utils/locale.ts";
type CountRow = { id: string } & (
 {type: 'collection'; ref: Zotero.Collection} | {type: 'search'; ref: Zotero.Search} |
 {type: 'duplicates'; ref: { _sets?: {_objects: Record<string, unknown>} }} |
 {type: 'group' | 'feed'; ref: { _libraryID: number }} |
 {type: 'library' | 'unfiled' | 'recentlyRead' | 'trash'; ref: {libraryID: number}});
import { getPref,setPref } from "../../utils/prefs.ts";
import { createCollectionItemCountClassNames,reconcileCollectionItemCount,removeOwnedCollectionItemCount,removeOwnedCollectionItemCountIfConflicting } from "./collectionItemCountDOM.ts";
import { config } from "../../config.ts";
import { invalidateCollectionsViewRow,refreshCollectionsViewRenderer,requireCollectionsView,waitForCollectionsViewReady } from "../../utils/zoteroPane.ts";
import { installIdempotentRenderItemPatch } from "./collectionItemCountPatch.ts";
import { createCountInvalidator,getCollectionItemCount,getCollectionRowItemCount } from "./collectionItemCountData.ts";
import { registerNotify } from "../../platform/zotero/notifier.ts";
import { replaceOwnedProperty } from "../../utils/ownedResource.ts";
import { getFirstSelectedCollectionOrSearch } from "../../utils/zoteroSelection.ts";
import { buildMenuPopup } from "../../platform/zotero/menu.ts";
import { isEnabel } from "../../utils/base.ts";
import { spRegisterMenu } from "../../../app/menus.ts";
  export var collectionItemCountClassNames = createCollectionItemCountClassNames(config.addonRef);
  export var collectionItemCountPatchKey = `${config.addonRef}CollectionItemCountPatch`;
  export var collectionItemCountRenderTokenKey = `${config.addonRef}CollectionItemCountRenderToken`;
  export var MAX_COLLECTION_COUNT_CACHE_ENTRIES = 256;
  export var MAX_TRACKED_COLLECTION_ROWS = 512;
  export function getCollectionItemCountCacheKey(row) {
    const libraryID = row.ref.libraryID ?? row.ref._libraryID ?? "";
    const refID = row.ref._id ?? row.ref.id ?? row.ref.key ?? "";
    return `${config.addonRef}:collection-count:${row.type}-${libraryID}-${refID}`;
  }
  export function pruneDetachedRows(rows) {
    for (const row of rows) {
      if (!row.isConnected) {
        rows.delete(row);
      }
    }
  }
  export async function collectionItemCount(collectionsView = requireCollectionsView(), owner = window) {
    await waitForCollectionsViewReady(collectionsView);
    const patchHost = collectionsView;
    const renderedRows = new Set<HTMLElement>();
    const animationFrames = new Set<number>();
    const scheduleFrame = callback => {
      const frame = owner.requestAnimationFrame(() => {
        animationFrames.delete(frame);
        callback();
      });
      animationFrames.add(frame);
    };
    let cacheOwner = addon.data.cache;
    const cacheKeys = new Set();
    // Restoring from the trash and moving an item under a parent only send "modify", so any change can alter a count.
    const invalidator = createCountInvalidator(() => {
      addon.data.cache = {};
      collectionsView.tree?.invalidate?.();
    }, 1000, owner);
    const stopWatching = watchCollectionCounts(() => invalidator.notify());
    const releasePatch = installIdempotentRenderItemPatch({
      host: patchHost,
      patchKey: collectionItemCountPatchKey,
      legacyOriginalKey: config.addonRef,
      createPatchedRenderItem: (originalRenderItem, isActive) => (index, selection, oldDiv, columns) => {
        const div = originalRenderItem.call(collectionsView, index, selection, oldDiv, columns);
        if (!isActive()) {
          return div;
        }
        pruneDetachedRows(renderedRows);
        renderedRows.add(div);
        while (renderedRows.size > MAX_TRACKED_COLLECTION_ROWS) {
          const oldestRow = renderedRows.values().next().value;
          if (!oldestRow) {
            break;
          }
          renderedRows.delete(oldestRow);
          const oldestPrimary = oldestRow.querySelector(".primary");
          if (oldestPrimary) {
            removeOwnedCollectionItemCount(oldestPrimary, collectionItemCountClassNames);
          }
          const oldestTokenHost = oldestRow;
          delete oldestTokenHost[collectionItemCountRenderTokenKey];
        }
        const renderToken = {};
        const tokenHost = div;
        tokenHost[collectionItemCountRenderTokenKey] = renderToken;
        const row = collectionsView.getRow(index) as unknown as CountRow;
        const cacheKey = getCollectionItemCountCacheKey(row);
        if (addon.data.cache !== cacheOwner) {
          cacheOwner = addon.data.cache;
          cacheKeys.clear();
        }
        const updateCount = async () => {
          let totalNumber = -1;
          const currentCacheOwner = cacheOwner;
          if (currentCacheOwner[cacheKey] !== undefined) {
            totalNumber = currentCacheOwner[cacheKey];
            cacheKeys.delete(cacheKey);
            cacheKeys.add(cacheKey);
          } else {
            totalNumber = await getCollectionRowItemCount(row);
            if (currentCacheOwner !== cacheOwner || addon.data.cache !== currentCacheOwner) {
              if (isActive()) {
                invalidateCollectionsViewRow(collectionsView, index);
              }
              return;
            }
            currentCacheOwner[cacheKey] = totalNumber;
            cacheKeys.delete(cacheKey);
            cacheKeys.add(cacheKey);
            while (cacheKeys.size > MAX_COLLECTION_COUNT_CACHE_ENTRIES) {
              const oldestKey = cacheKeys.values().next().value;
              if (oldestKey === undefined) {
                break;
              }
              cacheKeys.delete(oldestKey);
              delete currentCacheOwner[oldestKey];
            }
          }
          if (totalNumber === -1) {
            return;
          }
          if (currentCacheOwner !== cacheOwner || addon.data.cache !== currentCacheOwner || !isActive() || tokenHost[collectionItemCountRenderTokenKey] !== renderToken) {
            return;
          }
          const currentRow = collectionsView.getRow(index);
          const currentCacheKey = getCollectionItemCountCacheKey(currentRow);
          if (currentCacheKey !== cacheKey) {
            return;
          }
          const primary = div.querySelector(".primary");
          if (!primary) {
            return;
          }
          reconcileCollectionItemCount(primary, totalNumber, collectionItemCountClassNames);
          scheduleFrame(() => {
            if (!isActive() || tokenHost[collectionItemCountRenderTokenKey] !== renderToken) {
              return;
            }
            removeOwnedCollectionItemCountIfConflicting(primary, collectionItemCountClassNames);
          });
        };
        scheduleFrame(() => {
          updateCount().catch(error => {
            ztoolkit.log("Unable to update collection item count", error);
          });
        });
        return div;
      },
      onInstall: () => refreshCollectionsViewRenderer(collectionsView),
      onCleanup: () => {
        for (const frame of animationFrames) {
          owner.cancelAnimationFrame(frame);
        }
        animationFrames.clear();
        for (const div of renderedRows) {
          const primary = div.querySelector(".primary");
          if (primary) {
            removeOwnedCollectionItemCount(primary, collectionItemCountClassNames);
          }
          const tokenHost = div;
          delete tokenHost[collectionItemCountRenderTokenKey];
        }
        renderedRows.clear();
        refreshCollectionsViewRenderer(collectionsView);
      }
    });
    return () => {
      stopWatching();
      invalidator.cancel();
      releasePatch();
    };
  }
  /** Call back on every change that can alter the name or the item count of a collection or saved search. */
  function watchCollectionCounts(onChange: (event?: string, type?: string) => void) {
    const unregisterNotify = registerNotify(["item", "collection-item", "collection", "search", "trash"], onChange);
    const observer = Zotero.Prefs.registerObserver("recursiveCollections", () => onChange());
    return () => {
      unregisterNotify();
      Zotero.Prefs.unregisterObserver(observer);
    };
  }
  // Keys are the saved preference values; labels come from collectionSortLabels.
  export var sortFunctions: Record<string, (A, B, count: (collection) => number) => number> = {
    "No Sort": (A, B) => {
      return 0;
    },
    "Collection Name (A-Z)": (A, B) => Zotero.localeCompare(A.name, B.name),
    "Collection Name (Z-A)": (A, B) => Zotero.localeCompare(B.name, A.name),
    "Item Count (0-9)": (A, B, count) => count(A) - count(B),
    "Item Count (9-0)": (A, B, count) => count(B) - count(A)
  };
  export var collectionSortLabels = {
    "No Sort": "ui-collection-sort-none",
    "Collection Name (A-Z)": "ui-collection-sort-name-ascending",
    "Collection Name (Z-A)": "ui-collection-sort-name-descending",
    "Item Count (0-9)": "ui-collection-sort-count-ascending",
    "Item Count (9-0)": "ui-collection-sort-count-descending"
  };
  export function collectionSortLabel(value) {
    return getString(collectionSortLabels[value]);
  }
  export function patch() {
    const prototype = Zotero.CollectionTreeRow.prototype;
    const originalGetChildren = prototype.getChildren;
    const patchedGetChildren = function (this: Zotero.CollectionTreeRow) {
      const sortBy = getPref(`collectionItem.sortBy`);
      const children = originalGetChildren.call(this);
      const sortFunc = sortFunctions[sortBy];
      if (!sortFunc) {
        return children;
      }
      const counts = new Map<object, number>();
      const count = collection => {
        // Feeds hold no collections of items to count.
        if (!counts.has(collection)) counts.set(collection, "getChildItems" in collection ? getCollectionItemCount(collection) : 0);
        return counts.get(collection)!;
      };
      // collectionTree.jsx asks only libraries, collections and the feeds row for their children, and those return arrays.
      return [...children!].sort((A, B) => sortFunc(A, B, count));
    };
    return replaceOwnedProperty(prototype, "getChildren", patchedGetChildren);
  }
  /** Load the rows again in the current sort order; open collections stay open and the same rows stay selected. */
  export async function reloadCollectionTree(collectionsView) {
    const { selection } = collectionsView;
    const rowID = (index: number): string | undefined => collectionsView.getRow(index)?.id;
    const selected = Array.from(selection.selected as Set<number>, rowID), focused = rowID(selection.focused);
    await collectionsView.reload();
    const rowIndex = (id: string | undefined): number | false => collectionsView.getRowIndexByID(id);
    selection.selected = new Set(selected.map(rowIndex).filter(index => index !== false));
    const index = rowIndex(focused);
    if (index !== false) {
      selection.focused = selection.pivot = index;
      collectionsView.ensureRowIsVisible(index);
    }
    // reload() suppresses these until the caller has restored the selection.
    selection.selectEventsSuppressed = false;
  }
  async function reloadCollectionTrees() {
    for (const { ZoteroPane: pane } of Zotero.getMainWindows()) {
      // Zotero 11 has a tree in every library tab; Zotero 10 has one per window.
      const views = pane?.libraryViews ? pane.libraryViews.filter(view => view.loaded).map(view => view.collectionsView) : [pane?.collectionsView];
      for (const view of views) if (view) await reloadCollectionTree(view);
    }
  }
  let sortUsers = 0, restoreSort: (() => void) | undefined;
  export function sortCollectionItem(libraryView?: _ZoteroTypes.LibraryView) {
    const toolbar = libraryView ? libraryView.getElement("zotero-collections-toolbar") : document.querySelector("#zotero-collections-toolbar");
    if (!restoreSort) restoreSort = patch();
    sortUsers++;
    const sortButton = ztoolkit.UI.insertElementBefore({
      tag: "toolbarbutton",
      namespace: "xul",
      classList: ["zotero-tb-collection-sort"],
      styles: {
        listStyleImage: `url(chrome://${config.addonRef}/content/icons/collection-sort.svg)`,
        fill: "currentColor"
      }
    }, toolbar?.querySelector("spacer"));
    const onClick = event => {
      const sortBy = Object.keys(sortFunctions);
      const prefKey = `${config.addonRef}.collectionItem.sortBy`;
      buildMenuPopup({
        x: event.screenX,
        y: event.screenY
      }, sortBy.map(by => {
        return {
          tag: "menuitem",
          attributes: {
            label: collectionSortLabel(by),
            type: "checkbox",
            checked: (Zotero.Prefs.get(prefKey) || "No Sort") == by || undefined
          },
          listeners: [{
            type: "command",
            listener: async () => {
              Zotero.Prefs.set(prefKey, by);
              await reloadCollectionTrees();
            }
          }]
        };
      }));
    };
    sortButton?.addEventListener("click", onClick);
    let active = true;
    return () => {
      if (!active) {
        return;
      }
      active = false;
      sortButton?.removeEventListener("click", onClick);
      sortButton?.remove();
      if (--sortUsers === 0) { restoreSort?.(); restoreSort = undefined; }
    };
  }
  export var favoritePrefKey = `${config.addonRef}.collectionItem.favoriteKeys`;
  export async function favoriteCollections(libraryView?: _ZoteroTypes.LibraryView) {
    const owner = libraryView?.ownerDocument.defaultView ?? window;
    const root = libraryView ?? document;
    const suffix = libraryView ? "-" + libraryView.tabID : "";
    const id = "favorite-collections" + suffix;
    const splitterID = "favorite-splitter" + suffix;
    let active = true;
    let refreshGeneration = 0;
    let splitterCleanup;
    let rowUpdates: Array<() => Promise<void>> = [];
    const getParentCollectionInfo = (libraryID, key) => {
      const library = Zotero.Libraries.get(libraryID);
      if (!library) throw new Error(`Library not found: ${libraryID}`);
      const groupName = library.name;
      const names: string[] = [];
      const getCollectionState = collectionKey => {
        const col = Zotero.Collections.getByLibraryAndKey(libraryID, collectionKey) || Zotero.Searches.getByLibraryAndKey(libraryID, collectionKey);
        if (!col) {
          throw new Error(`Collection not found: ${libraryID}/${collectionKey}`);
        }
        names.push(col.name);
        return {
          name: col.name,
          parentKey: col.parentKey || ""
        };
      };
      while (key) {
        key = getCollectionState(key).parentKey;
      }
      return groupName + "/" + names.reverse().join("/");
    };
    const refresh = async () => {
      if (!active) {
        return;
      }
      const generation = ++refreshGeneration;
      splitterCleanup?.();
      splitterCleanup = undefined;
      rowUpdates = [];
      root.querySelector("#" + id)?.remove();
      root.querySelector("#" + splitterID)?.remove();
      let data = JSON.parse(String(Zotero.Prefs.get(favoritePrefKey) || "[]"));
      if (data.length == 0) {
        return;
      }
      const beforeNode = libraryView ? libraryView.getElement("zotero-collections-tree-container") : document.querySelector("#zotero-collections-tree-container");
      const height = getPref(`favoriteCollections.height`) || 0;
      const collapsed = getPref(`favoriteCollections.collapsed`);
      const minHeight = 25;
      const container = ztoolkit.UI.insertElementBefore({
        tag: "div",
        id,
        styles: {
          display: "flex",
          flexDirection: "column",
          padding: "0px 8px",
          minHeight: minHeight + "px",
          paddingBottom: "4px",
          overflow: "auto",
          height: height ? height + "px" : "50px"
        },
        attributes: {
          collapsed
        },
        children: [
        // 块名称
        {
          tag: "div",
          id: "title",
          styles: {
            marginBottom: "4px",
            display: "flex",
            alignItems: "center"
          },
          children: [{
            tag: "span",
            styles: {
              display: "inline-block",
              width: "16px",
              height: "16px",
              fill: "#f5c050"
            },
            properties: {
              innerHTML: `<svg width="16" height="16" viewBox="0 0 28 28" xmlns="http://www.w3.org/2000/svg" class="video-fav-icon video-toolbar-item-icon" data-v-b42ec39c=""><path fill-rule="evenodd" clip-rule="evenodd" d="M19.8071 9.26152C18.7438 9.09915 17.7624 8.36846 17.3534 7.39421L15.4723 3.4972C14.8998 2.1982 13.1004 2.1982 12.4461 3.4972L10.6468 7.39421C10.1561 8.36846 9.25639 9.09915 8.19315 9.26152L3.94016 9.91102C2.63155 10.0734 2.05904 11.6972 3.04049 12.6714L6.23023 15.9189C6.96632 16.6496 7.29348 17.705 7.1299 18.7605L6.39381 23.307C6.14844 24.6872 7.62063 25.6614 8.84745 25.0119L12.4461 23.0634C13.4276 22.4951 14.6544 22.4951 15.6359 23.0634L19.2345 25.0119C20.4614 25.6614 21.8518 24.6872 21.6882 23.307L20.8703 18.7605C20.7051 17.705 21.0339 16.6496 21.77 15.9189L24.9597 12.6714C25.9412 11.6972 25.3687 10.0734 24.06 9.91102L19.8071 9.26152Z"></path></svg>`
            }
          }, {
            tag: "span",
            styles: {
              marginLeft: "5px"
            },
            properties: {
              textContent: getString("ui-favorites-count", { args: { count: data.length } })
            }
          }]
        }, {
          tag: "div",
          id: "rows",
          styles: {}
        }]
      }, beforeNode);
      const isCurrent = () => active && generation === refreshGeneration && container.isConnected;
      const splitter = ztoolkit.UI.insertElementBefore({
        tag: "splitter",
        id: splitterID,
        namespace: "xul",
        attributes: {
          orient: "vertical",
          collapse: "before",
          state: collapsed ? "collapsed" : ""
        },
        styles: {
          // marginBottom: "4px"
        }
      }, beforeNode);
      const onSplitterMouseMove = () => {
        if (!isCurrent()) {
          return;
        }
        const state = splitter.getAttribute("state");
        if (state == "dragging") {
          if (container.offsetHeight < minHeight) {
            container.style.height = minHeight + "px";
          }
          setPref(`favoriteCollections.collapsed`, false);
          setPref(`favoriteCollections.height`, container.offsetHeight);
        } else if (state == "collapsed") {
          setPref(`favoriteCollections.collapsed`, true);
        }
      };
      splitter.addEventListener("mousemove", onSplitterMouseMove);
      splitterCleanup = () => {
        splitter.removeEventListener("mousemove", onSplitterMouseMove);
      };
      const rowsNode = container.querySelector("#rows");
      const countItems = async (collection: Zotero.Collection | Zotero.Search) =>
        String(collection instanceof Zotero.Search ? (await collection.search()).length : getCollectionItemCount(collection));
      for (const colData of data) {
        if (!isCurrent()) {
          return;
        }
        let collection;
        let count = "-";
        try {
          if (colData.type == "search") {
            collection = await Zotero.Searches.getByLibraryAndKeyAsync(colData.libraryID, colData.key);
          } else {
            collection = await Zotero.Collections.getByLibraryAndKeyAsync(colData.libraryID, colData.key);
          }
          count = await countItems(collection);
        } catch (e) {
          ztoolkit.log(e);
          continue;
        }
        if (!isCurrent()) {
          return;
        }
        if (!collection) {
          continue;
        }
        const row = ztoolkit.UI.appendElement({
          tag: "div",
          classList: ["item"],
          attributes: {
            title: getParentCollectionInfo(colData.libraryID, colData.key)
          },
          styles: {
            padding: "4px",
            paddingLeft: "1.5em",
            paddingRight: "9px",
            borderRadius: "5px"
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
                alignItems: "center"
              },
              children: [{
                tag: "span",
                classList: ["icon", "icon-css", colData.type == "search" ? "icon-search" : "icon-collection", "cell-icon"],
                styles: {
                  width: "16px",
                  height: "16px"
                }
              }, {
                tag: "span",
                classList: ["name"],
                styles: {
                  marginLeft: "5px"
                },
                properties: {
                  innerText: collection.name
                }
              }]
            }, {
              tag: "span",
              classList: ["count"],
              properties: {
                innerText: count
              }
            }],
            listeners: [{
              type: "click",
              listener: () => {
                if (colData.type == "search") {
                  (libraryView?.collectionsView ?? requireCollectionsView()).selectSearch(collection.id);
                } else {
                  (libraryView?.collectionsView ?? requireCollectionsView()).selectCollection(collection.id);
                }
              }
            }, {
              type: "contextmenu",
              listener: event => {
                buildMenuPopup({
                  x: event.screenX,
                  y: event.screenY
                }, [{
                  tag: "menuitem",
                  attributes: {
                    label: getString("ui-move-up")
                  },
                  listeners: [{
                    type: "command",
                    listener: () => {
                      const index = data.indexOf(colData);
                      if (index == 0) {
                        return;
                      }
                      const preData = data[index - 1];
                      data[index - 1] = colData;
                      data[index] = preData;
                      Zotero.Prefs.set(favoritePrefKey, JSON.stringify(data));
                    }
                  }]
                }, {
                  tag: "menuitem",
                  attributes: {
                    label: getString("ui-move-down")
                  },
                  listeners: [{
                    type: "command",
                    listener: () => {
                      const index = data.indexOf(colData);
                      if (index == data.length - 1) {
                        return;
                      }
                      const nextData = data[index + 1];
                      data[index + 1] = colData;
                      data[index] = nextData;
                      Zotero.Prefs.set(favoritePrefKey, JSON.stringify(data));
                    }
                  }]
                }, {
                  tag: "menuseparator"
                }, {
                  tag: "menuitem",
                  attributes: {
                    label: getString("ui-remove-favorite")
                  },
                  listeners: [{
                    type: "command",
                    listener: () => {
                      data = data.filter(i => i.libraryID != colData.libraryID || i.key != colData.key);
                      Zotero.Prefs.set(favoritePrefKey, JSON.stringify(data));
                    }
                  }]
                }]);
              }
            }]
          }]
        }, rowsNode);
        rowUpdates.push(async () => {
          const items = await countItems(collection);
          if (!isCurrent()) return;
          row.title = getParentCollectionInfo(colData.libraryID, colData.key);
          row.querySelector(".name").innerText = collection.name;
          row.querySelector(".count").innerText = items;
        });
      }
    };
    const logFailure = error => {
      ztoolkit.log("Unable to refresh favorite collections", error);
    };
    const scheduleRefresh = () => {
      refresh().catch(logFailure);
    };
    await refresh();
    const observer = Zotero.Prefs.registerObserver(favoritePrefKey, scheduleRefresh);
    let deleted = false;
    const invalidator = createCountInvalidator(() => {
      if (deleted) {
        // A favourite that no longer exists loses its row.
        deleted = false;
        scheduleRefresh();
        return;
      }
      for (const update of rowUpdates) update().catch(logFailure);
    }, 1000, owner);
    const stopWatching = watchCollectionCounts((event, type) => {
      if (event === "delete" && (type === "collection" || type === "search")) deleted = true;
      invalidator.notify();
    });
    /** The collection or saved search the menu was opened on; Zotero 11 does not select it on a right-click. */
    const getMenuTarget = ({ collectionTreeRows }: { collectionTreeRows?: Zotero.CollectionTreeRow[] }) => {
      const target = collectionTreeRows ? collectionTreeRows[0]?.ref : getFirstSelectedCollectionOrSearch(requireCollectionsView());
      return ["search", "collection"].includes(target?.objectType) ? target : undefined;
    };
    const isInFavorite = context => {
      const data = JSON.parse(String(Zotero.Prefs.get(favoritePrefKey) || "[]"));
      const col = getMenuTarget(context);
      if (!col) {
        return -1;
      }
      return data.some(i => col.key == i.key && col.libraryID == i.libraryID) ? 1 : 0;
    };
    const updateFavorites = (context, change: (data: any[], col: any) => any[]) => {
      const col = getMenuTarget(context);
      if (!col) throw new Error("No collection or saved search was chosen.");
      const data = JSON.parse(String(Zotero.Prefs.get(favoritePrefKey) || "[]"));
      Zotero.Prefs.set(favoritePrefKey, JSON.stringify(change(data, col)));
    };
    const releaseMenu = spRegisterMenu({
      menuID: "refolio-favorite-collections-menu",
      target: "main/library/collection",
      menus: [{
        menuType: "submenu",
        l10nID: "stylepersonal-menu-favorite-collections",
        menus: [{
          menuType: "menuitem",
          l10nID: "stylepersonal-menu-add-favorite",
          onShowing: (_event, context) => context.setVisible(isInFavorite(context) == 0),
          onCommand: (_event, context) => updateFavorites(context, (data, col) => [{
            type: col.objectType,
            key: col.key,
            libraryID: col.libraryID
          }, ...data])
        }, {
          menuType: "menuitem",
          l10nID: "stylepersonal-menu-remove-favorite",
          onShowing: (_event, context) => context.setVisible(isInFavorite(context) == 1),
          onCommand: (_event, context) => updateFavorites(context, (data, col) => data.filter(i => i.key != col.key || i.libraryID != col.libraryID))
        }]
      }]
    });
    return () => {
      if (!active) {
        return;
      }
      active = false;
      refreshGeneration += 1;
      splitterCleanup?.();
      splitterCleanup = undefined;
      Zotero.Prefs.unregisterObserver(observer);
      stopWatching();
      invalidator.cancel();
      root.querySelector("#" + id)?.remove();
      root.querySelector("#" + splitterID)?.remove();
      releaseMenu();
    };
  }
  export async function initCollectionTree(libraryView?: _ZoteroTypes.LibraryView) {
    const collectionsView = libraryView?.collectionsView ?? requireCollectionsView();
    await waitForCollectionsViewReady(collectionsView);
    const cleanups: Array<() => void> = [];
    const collectionItemCountEnabled = Boolean(isEnabel("collectionItemCount"));
    const sortCollectionItemEnabled = Boolean(isEnabel("sortCollectionItem"));
    const treeCleanups: Array<() => void> = [];
    if (sortCollectionItemEnabled) {
      treeCleanups.push(sortCollectionItem(libraryView));
    }
    if (collectionItemCountEnabled) {
      cleanups.push(await collectionItemCount(collectionsView, libraryView?.ownerDocument.defaultView ?? window));
    }
    const sortBy = getPref(`collectionItem.sortBy`);
    if (sortCollectionItemEnabled && sortBy && sortBy !== "No Sort") {
      // Zotero loaded the tree before it could be sorted.
      await reloadCollectionTree(collectionsView);
    }
    if (isEnabel("favoriteCollections")) {
      treeCleanups.push(await favoriteCollections(libraryView));
    }
    return () => {
      for (const cleanup of [...treeCleanups, ...cleanups].reverse()) {
        cleanup();
      }
    };
  }
