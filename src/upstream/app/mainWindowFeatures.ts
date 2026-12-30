import { addColorNameTag,isEnabel } from "../utils/base.ts";
import { patchTabMenu } from "../features/tabs/tabMenu.ts";
import { registerTLDRPane } from "../features/reader/TLDR.ts";
import { startAnnotationColorsFeature } from "../features/annotations/annotationColors.ts";
import { mergeAnnotations,registerAttachmentVersionSwitch } from "../features/reader/reader.ts";
import { PDFStyles } from "../features/reader/PDFStyles.ts";
import { ToggleSidebar,registerSidebarShortcuts } from "../features/reader/toggleSidebar.ts";
import { AddTags,initTags } from "../features/tags/tags.ts";
import { GraphView } from "../features/collections/graphView.ts";
import { registerAllButtons } from "../features/workspace/buttons.ts";
import { registerNotify } from "../platform/zotero/notifier.ts";
import { handleItemActivity } from "./itemActivity.ts";
import { patchAll } from "../platform/zotero/patches.ts";
import { initStorage } from "../platform/persistence/storage.ts";
import { startDeferredItemTree } from "../features/item-tree/itemTreeLifecycle.ts";
import { ItemTree } from "../features/item-tree/itemTreeColumns.ts";
import { reportFeatureFailure } from "../../app/hooks.ts";
import { getPref } from "../utils/prefs.ts";
import { Record } from "../features/reader/record.ts";
import { addStyle } from "../features/workspace/style.ts";
import { ViewManager } from "../features/item-tree/viewManager.ts";
import { initCollectionTree } from "../features/collections/collectionTree.ts";
import { registerAllCommands } from "../features/workspace/prompt.ts";
import { FulltextTranslate } from "../features/reader/fulltextTranslate.ts";
  export var enabled = key => () => Boolean(isEnabel(key));
  export function createImmediateFeatures() {
    return [{
      id: "tab-menu", scope: "window",
      isEnabled: enabled("tabMenu"),
      start: ({ window }) => patchTabMenu(window.document)
    }, {
      id: "tldr-pane",
      isEnabled: enabled("tldr"),
      start: ({
        window
      }) => registerTLDRPane(window)
    }, {
      id: "annotation-colors",
      isEnabled: enabled("annotationColors"),
      start: () => startAnnotationColorsFeature()
    }, {
      id: "merge-annotations",
      isEnabled: enabled("reader.mergeAnnotations"),
      start: () => mergeAnnotations()
    }, {
      id: "pdf-styles",
      isEnabled: enabled("PDFStyles"),
      start: () => {
        const pdfStyles = new PDFStyles();
        return () => pdfStyles.destroy();
      }
    }, {
      id: "attachment-version-switch",
      isEnabled: enabled("reader.attachmentVersionSwitch"),
      start: () => registerAttachmentVersionSwitch()
    }, {
      id: "annotation-color-tags",
      start: () => addColorNameTag()
    }, {
      id: "sidebar-toggle", scope: "library",
      isEnabled: enabled("toogleSidebar"),
      start: ({ libraryView, window }) => {
        const feature = new ToggleSidebar(libraryView);
        return () => feature.destroy();
      }
    }, {
      id: "sidebar-shortcuts",
      isEnabled: enabled("toogleSidebar"),
      start: () => registerSidebarShortcuts()
    }];
  }
  export function createStandardFeatures() {
    return [{
      id: "add-tags",
      isEnabled: enabled("addTags"),
      start: () => {
        const addTags = new AddTags();
        return () => addTags.destroy();
      }
    }, {
      id: "graph-view", scope: "library",
      isEnabled: enabled("graphView"),
      start: ({ libraryView, window }) => {
        const graphView = new GraphView(libraryView, window);
        return () => graphView.destroy();
      }
    }, {
      id: "toolbar-buttons", scope: "window",
      start: ({ window }) => registerAllButtons(window.document)
    }, {
      id: "item-activity",
      start: () => registerNotify(["tab"], handleItemActivity)
    }, {
      id: "zotero-patches", scope: "library",
      start: ({ libraryView, window }) => patchAll(libraryView?.itemsView, window)
    }, {
      id: "storage",
      start: () => initStorage()
    }, {
      id: "item-tree", scope: "columns",
      start: context => {
        context.itemTree = new ItemTree();
        return startDeferredItemTree(context, context.itemTree, reportFeatureFailure);
      }
    }, {
      id: "item-tree-view", scope: "library",
      start: ({ itemTree, window, libraryView }) => itemTree?.attachView(libraryView?.itemsView ?? window.ZoteroPane.itemsView, window)
    }, {
      id: "reading-time-recorder", scope: "window",
      isEnabled: () => Boolean(getPref("readingProgress.recordingEnabled")),
      start: ({ addon, window }) => {
        const record = new Record(window);
        const recorders = addon.api.readingRecorders ??= new Set<Record>();
        recorders.add(record);
        // The recorder saves unsaved reading time on destroy; storage stops after it and must receive that save.
        return async () => {
          try {
            await record.destroy();
          } finally {
            recorders.delete(record);
            if (!recorders.size) delete addon.api.readingRecorders;
          }
        };
      }
    }, {
      id: "custom-style", scope: "window",
      start: ({
        window
      }) => addStyle(window.document)
    }];
  }
  export function createFinalFeatures(shutdownSignal) {
    return [{
      id: "nested-tags", scope: "library",
      isEnabled: enabled("tags"),
      start: ({ libraryView }) => initTags(shutdownSignal, libraryView)
    }, {
      id: "view-manager", scope: "library",
      isEnabled: enabled("viewManager"),
      start: ({ libraryView, window }) => {
        const viewManager = new ViewManager(libraryView);
        return () => viewManager.destroy();
      }
    }, {
      id: "collection-tree", scope: "library",
      start: ({ libraryView }) => initCollectionTree(libraryView)
    }, {
      id: "commands", scope: "window",
      isEnabled: () => isEnabel("commands") || isEnabel("fulltextTranslate"),
      start: ({ window }) => registerAllCommands(window)
    }, {
      id: "fulltext-translate",
      isEnabled: enabled("fulltextTranslate"),
      start: () => {
        const feature = new FulltextTranslate();
        return () => feature.destroy();
      }
    }];
  }
