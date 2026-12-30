import { config } from "../../config.ts";
import { isEnabel } from "../../utils/base.ts";
import { syncStyleElement } from "./styleElement.ts";
import { getReaderInstances,getReaderOuterDocument } from "../../utils/reader.ts";
import { acquirePatch } from "../../platform/zotero/patches.ts";
  export var CUSTOM_STYLE_ID = `${config.addonRef}-custom-style`;
  export var PACKAGED_STYLE_ID = `${config.addonRef}-packaged-style`;
  export var TAG_COLOR_STYLE_ID = `${config.addonRef}-tag-color-style`;
  export var CUSTOM_STYLE_ENABLE_PREF = `${config.addonRef}.function.styleEditor.enable`;
  export var CUSTOM_STYLE_VALUE_PREF = `${config.addonRef}.styleEditor.value`;
  export function readCustomStyle() {
    if (!isEnabel("styleEditor")) {
      return undefined;
    }
    const value = Zotero.Prefs.get(CUSTOM_STYLE_VALUE_PREF);
    if (typeof value === "string") {
      return value;
    } else {
      return undefined;
    }
  }
  function observeCustomStyle(onChange: () => void) {
    const observers = [CUSTOM_STYLE_ENABLE_PREF, CUSTOM_STYLE_VALUE_PREF].map(key => Zotero.Prefs.registerObserver(key, onChange));
    return () => observers.forEach(observer => Zotero.Prefs.unregisterObserver(observer));
  }
  // Readers of every main window are listed together in Zotero.Reader, so the windows share one owner of their styles.
  function addReaderStyle() {
    let active = true;
    const syncDocument = doc => {
      if (!active) {
        return;
      }
      try {
        syncStyleElement(doc, CUSTOM_STYLE_ID, readCustomStyle());
      } catch {}
    };
    const syncReader = async reader => {
      try {
        await reader._initPromise;
      } catch {
        return;
      }
      if (!active) {
        return;
      }
      const doc = getReaderOuterDocument(reader);
      if (doc) {
        syncDocument(doc);
      }
    };
    const syncReaders = () => {
      for (const reader of getReaderInstances()) {
        syncReader(reader);
      }
    };
    const toolbarHandler = ({
      doc
    }) => {
      syncDocument(doc);
    };
    Zotero.Reader.registerEventListener("renderToolbar", toolbarHandler, config.addonID);
    const stopObserving = observeCustomStyle(syncReaders);
    syncReaders();
    return () => {
      active = false;
      Zotero.Reader.unregisterEventListener("renderToolbar", toolbarHandler);
      stopObserving();
      for (const reader of getReaderInstances()) {
        try {
          const doc = getReaderOuterDocument(reader);
          if (doc) {
            syncStyleElement(doc, CUSTOM_STYLE_ID, undefined);
          }
        } catch {}
      }
    };
  }
  export function addStyle(mainDocument = document) {
    mainDocument.getElementById(PACKAGED_STYLE_ID)?.remove();
    const styles = ztoolkit.UI.createElement(mainDocument, "link", {
      id: PACKAGED_STYLE_ID,
      properties: {
        type: "text/css",
        rel: "stylesheet",
        href: `chrome://${config.addonRef}/content/zoteroPane.css`
      }
    });
    mainDocument.documentElement.appendChild(styles);
    const syncMainDocument = () => syncStyleElement(mainDocument, CUSTOM_STYLE_ID, readCustomStyle());
    const stopObserving = observeCustomStyle(syncMainDocument);
    syncMainDocument();
    const releaseReaderStyle = acquirePatch(Zotero.Reader, CUSTOM_STYLE_ID, addReaderStyle);
    let cssString = ``;
    for (const color of [...Zotero.Tags.getColors(1)].map(i => i[1].color)) {
      cssString += `
      .colored.tag-selector-item[data-color="${color.toLowerCase()}"]:not(.emoji)::before {
        background-color: ${color};
      }
      .colored.selected.tag-selector-item[data-color="${color.toLowerCase()}"]:not(.emoji) {
        background-color: ${color};
      }
    `;
    }
    syncStyleElement(mainDocument, TAG_COLOR_STYLE_ID, cssString);
    return () => {
      releaseReaderStyle();
      stopObserving();
      syncStyleElement(mainDocument, CUSTOM_STYLE_ID, undefined);
      mainDocument.getElementById(PACKAGED_STYLE_ID)?.remove();
      mainDocument.getElementById(TAG_COLOR_STYLE_ID)?.remove();
    };
  }

