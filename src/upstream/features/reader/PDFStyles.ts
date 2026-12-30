import { setPref,getPref } from "../../utils/prefs.ts";
import { config } from "../../config.ts";
import { registerNotify } from "../../platform/zotero/notifier.ts";
import { getReaderInstances,getReaderViewWindow } from "../../utils/reader.ts";
import { getTimers } from "../../utils/timers.ts";
import { takeStaleOwnedEntries } from "./readerResourceLifecycle.ts";
import { getString } from "../../utils/locale.ts";
import { ownTemporaryMenuPopup } from "../../platform/zotero/menu.ts";
  interface PDFStyle { name?: string; selected?: boolean; css?: string; color?: string; }
  interface StyledView { win: any; css: string; color: string; element?: Element; }

  function defaultPDFStyles(): PDFStyle[] {
    return [{
      name: "☀️",
      selected: false,
      css: `
            canvas{filter: none !important; }
          `
    }, {
      name: "✨",
      selected: false,
      css: `
            canvas{filter: invert(84%) sepia(59%) saturate(210%) hue-rotate(185deg) brightness(93%) contrast(88%) !important; }
          `
    }, {
      name: "🌙",
      selected: false,
      css: `
            canvas{filter: brightness(0.91) grayscale(0.15) invert(0.95) sepia(0.65) hue-rotate(180deg) !important; }
          `
    }, {
      name: getString("pdf-style-beige"),
      selected: false,
      color: `#ede9e1`
    }, {
      name: getString("pdf-style-green"),
      selected: false,
      color: `#e8ede4`
    }, {
      name: getString("pdf-style-sage"),
      selected: false,
      color: `#c8edcc`
    }, {
      name: getString("pdf-style-sky-blue"),
      selected: false,
      color: `#dbe2f2`
    }, {
      name: getString("pdf-style-grass-green"),
      selected: false,
      color: `#e2eccd`
    }];
  }
  function loadPDFStyles(): PDFStyle[] {
    let pdfStyles: unknown;
    try {
      pdfStyles = JSON.parse(String(getPref(`PDFStyles`) || "[]"));
    } catch (error) {
      ztoolkit.log("The saved PDF styles are not valid JSON, using the default ones", error);
    }
    return Array.isArray(pdfStyles) && pdfStyles.length ? pdfStyles : defaultPDFStyles();
  }
  function savePDFStyles(pdfStyles: PDFStyle[]) {
    setPref(`PDFStyles`, JSON.stringify(pdfStyles));
  }

  export class PDFStyles {
    declare active: boolean;
    declare readerResources: Map<any, any>;
    declare toolbarHandler: ({ reader }: { reader: any; }) => Promise<void>;
    declare unregisterTabNotifier: () => void;
    declare pruneTimer: number | undefined;

    constructor() {
      this.active = true;
      this.readerResources = new Map();
      this.toolbarHandler = async ({
        reader
      }) => {
        if (!this.active) {
          return;
        }
        this.pruneReaderResources();
        const resources = this.getReaderResources(reader);
        try {
          await this.insertButton(reader, resources);
        } catch (error) {
          if (this.active) {
            ztoolkit.log("PDF style toolbar setup failed", error);
          }
        }
      };
      Zotero.Reader.registerEventListener("renderToolbar", this.toolbarHandler, config.addonID);
      this.unregisterTabNotifier = registerNotify(["tab"], async () => {
        this.schedulePrune();
      });
      // Readers that are already open do not render their toolbar again.
      for (const reader of getReaderInstances()) {
        this.toolbarHandler({ reader });
      }
    }
    destroy() {
      if (!this.active) {
        return;
      }
      this.active = false;
      this.unregisterTabNotifier();
      Zotero.Reader.unregisterEventListener("renderToolbar", this.toolbarHandler);
      if (this.pruneTimer !== undefined) {
        getTimers().clearTimeout(this.pruneTimer);
        this.pruneTimer = undefined;
      }
      this.pruneReaderResources([]);
    }
    getReaderResources(reader) {
      let resources = this.readerResources.get(reader);
      if (!resources) {
        resources = {
          buttons: new Set(),
          menuPopupCleanups: new Set(),
          timers: new Set(),
          viewObserver: undefined,
          views: new Map<Document, StyledView>()
        };
        this.readerResources.set(reader, resources);
      }
      return resources;
    }
    isReaderResourceActive(reader, resources) {
      return this.active && this.readerResources.get(reader) === resources;
    }
    pruneReaderResources(liveReaders = getReaderInstances()) {
      const stale = takeStaleOwnedEntries(this.readerResources, liveReaders, reader => reader);
      for (const [reader, resources] of stale) {
        this.releaseReaderResources(reader, resources);
      }
    }
    schedulePrune() {
      if (!this.active || this.pruneTimer !== undefined) {
        return;
      }
      this.pruneTimer = getTimers().setTimeout(() => {
        this.pruneTimer = undefined;
        this.pruneReaderResources();
      }, 100);
    }
    releaseReaderResources(reader, resources) {
      for (const cleanup of [...resources.menuPopupCleanups]) {
        try {
          cleanup();
        } catch {}
      }
      resources.menuPopupCleanups.clear();
      for (const timer of resources.timers) {
        getTimers().clearTimeout(timer);
      }
      resources.timers.clear();
      for (const button of resources.buttons) {
        try {
          button.remove();
        } catch {}
      }
      resources.buttons.clear();
      try {
        resources.viewObserver?.disconnect();
      } catch {}
      for (const view of resources.views.values()) {
        try {
          view.element?.remove();
        } catch {}
        this.restoreColorPatch(view.win);
      }
      resources.views.clear();
    }
    setColor(win, color) {
      const serializedColor = JSON.stringify(color && (color.startsWith("#") || color.startsWith("rgb")) ? color : "");
      win.eval(`
      (() => {
        const proto = globalThis.CanvasRenderingContext2D?.prototype;
        if (!proto || typeof proto.fillRect !== "function") return;
        const marker = "__zoteroStylePDFStylesFillRect";
        const previous = proto[marker];
        if (previous && proto.fillRect === previous.wrapper) {
          previous.color = ${serializedColor};
          return;
        }
        const legacyOriginal = proto._fillRect;
        if (typeof legacyOriginal === "function" && proto.fillRect !== legacyOriginal) {
          proto.fillRect = legacyOriginal;
          delete proto._fillRect;
        }
        const state = { original: proto.fillRect, color: ${serializedColor} };
        state.wrapper = function(x, y, width, height) {
          try {
            if (state.color && this.canvas.getAttribute("role") == "presentation" && this.fillStyle == "#ffffff") {
              this.fillStyle = state.color;
            }
          } catch { /* Ignore unavailable legacy UI state. */ }
          return state.original.call(this, x, y, width, height);
        };
        proto[marker] = state;
        proto.fillRect = state.wrapper;
      })();
      `);
    }
    restoreColorPatch(win) {
      try {
        win.eval(`
        (() => {
          const proto = globalThis.CanvasRenderingContext2D?.prototype;
          const marker = "__zoteroStylePDFStylesFillRect";
          const state = proto?.[marker];
          if (!proto || !state) return;
          if (proto.fillRect === state.wrapper) proto.fillRect = state.original;
          delete proto[marker];
        })();
      `);
      } catch {}
    }
    /** Bring the views of a reader in line with the selected style, leaving those that already show it alone. */
    applyStyle(reader, resources = this.getReaderResources(reader)) {
      if (!this.isReaderResourceActive(reader, resources)) {
        return;
      }
      const style = loadPDFStyles().find(e => e.selected);
      const css = style?.css || "";
      const color = style?.color || "";
      const views: Map<Document, StyledView> = resources.views;
      const windows = [reader._internalReader?._primaryView, reader._internalReader?._secondaryView]
        .map(getReaderViewWindow).filter(win => win?.document?.head);
      for (const doc of views.keys()) {
        if (!windows.some(win => win.document === doc)) {
          views.delete(doc);
        }
      }
      for (const win of windows) {
        const view: StyledView = views.get(win.document) ?? { win, css: "", color: "" };
        views.set(win.document, view);
        if (view.css !== css) {
          view.element?.remove();
          view.element = css ? ztoolkit.UI.appendElement({
            enableElementRecord: false,
            tag: "style",
            id: "pdf-css",
            namespace: "html",
            properties: {
              innerHTML: css
            }
          }, win.document.head) : undefined;
          view.css = css;
        }
        // EPUB and snapshot views have no page canvas to color.
        if (view.color !== color && win.PDFViewerApplication) {
          this.setColor(win, color);
          win.PDFViewerApplication.pdfViewer?.refresh();
          view.color = color;
        }
      }
    }
    applyStyleToAllReaders() {
      for (const reader of getReaderInstances()) {
        this.applyStyle(reader);
      }
    }
    /** A reload, such as after rotating pages, and split view create view iframes without rendering the toolbar again. */
    watchViews(reader, resources) {
      if (resources.viewObserver) {
        return;
      }
      const applyWhenLoaded = iframe => {
        iframe.addEventListener("load", () => this.applyStyle(reader, resources), {
          once: true
        });
      };
      const readerWindow = reader._iframeWindow;
      resources.viewObserver = new readerWindow.MutationObserver(mutations => {
        for (const mutation of mutations) {
          Array.from<Element>(mutation.addedNodes).filter(node => node.localName === "iframe").forEach(applyWhenLoaded);
        }
      });
      for (const container of readerWindow.document.querySelectorAll("#primary-view, #secondary-view")) {
        container.querySelectorAll("iframe").forEach(applyWhenLoaded);
        resources.viewObserver.observe(container, {
          childList: true
        });
      }
    }
    /**
     * 插入操作按钮
     * @param reader
     */
    async insertButton(reader, resources) {
      if (!this.isReaderResourceActive(reader, resources)) {
        return;
      }
      const addUpdatePref = async (edited?: PDFStyle) => {
        const dialogData: { name: any; color: any; css: any; } & { _lastButtonId?: string; unloadLock?: { promise: Promise<void> } } = {
          name: edited?.name,
          color: edited?.color,
          css: edited?.css
        };
        const dialog = new ztoolkit.Dialog(3, 1).setDialogData(dialogData).addCell(0, 0, {
          tag: "input",
          id: "name",
          attributes: {
            "data-bind": "name",
            "data-prop": "value",
            type: "text",
            placeholder: getString("ui-name")
          },
          styles: {
            flex: "1",
            minWidth: "200px",
            maxHeight: "2em",
            height: "2em",
            margin: "5px 0"
          }
        }).addCell(1, 0, {
          tag: "input",
          id: "color",
          attributes: {
            "data-bind": "color",
            "data-prop": "value",
            type: "text",
            placeholder: getString("ui-color-code-example")
          },
          styles: {
            flex: "1",
            minWidth: "200px",
            maxHeight: "2em",
            height: "2em",
            margin: "5px 0"
          }
        }).addCell(2, 0, {
          tag: "input",
          id: "css",
          attributes: {
            "data-bind": "css",
            "data-prop": "value",
            type: "text",
            placeholder: getString("ui-css-code-example")
          },
          styles: {
            flex: "1",
            minWidth: "200px",
            maxHeight: "2em",
            height: "2em",
            margin: "5px 0"
          }
        }).addButton(getString(edited ? "ui-update" : "ui-add"), "addUpdate");
        if (edited) {
          dialog.addButton(getString("ui-remove"), "remove");
        }
        dialog.addButton(getString("ui-cancel"), "cancel");
        dialog.open(getString("ui-pdf-style"), {
          height: 200,
          width: 300,
          centerscreen: true,
          resizable: true
        });
        await dialogData.unloadLock?.promise;
        if (!this.active || !["addUpdate", "remove"].includes(dialogData._lastButtonId ?? "")) {
          return;
        }
        // The dialog leaves the menu usable, so the list may have changed while it was open.
        const pdfStyles = loadPDFStyles();
        const index = pdfStyles.findIndex(e => edited && e.name === edited.name && e.css === edited.css && e.color === edited.color);
        if (dialogData._lastButtonId == "addUpdate") {
          if (index >= 0) {
            pdfStyles[index].name = dialogData.name;
            pdfStyles[index].css = dialogData.css;
            pdfStyles[index].color = dialogData.color;
            new ztoolkit.ProgressWindow(config.addonName).createLine({
              text: getString("ui-update"),
              type: "success"
            }).show();
          } else {
            pdfStyles.push({
              name: dialogData.name,
              css: dialogData.css,
              color: dialogData.color,
              selected: false
            });
            new ztoolkit.ProgressWindow(config.addonName).createLine({
              text: getString("ui-add"),
              type: "success"
            }).show();
          }
        }
        if (dialogData._lastButtonId == "remove" && index >= 0) {
          pdfStyles.splice(index, 1);
          new ztoolkit.ProgressWindow(config.addonName).createLine({
            text: getString("ui-remove"),
            type: "success"
          }).show();
        }
        savePDFStyles(pdfStyles);
        this.applyStyleToAllReaders();
      };
      let readerWin;
      let viewerWin;
      while (this.isReaderResourceActive(reader, resources) && !(readerWin = reader?._iframeWindow?.wrappedJSObject)) {
        await Zotero.Promise.delay(10);
      }
      while (this.isReaderResourceActive(reader, resources) && !(viewerWin = getReaderViewWindow(reader?._internalReader?._primaryView))) {
        await Zotero.Promise.delay(10);
      }
      if (!this.isReaderResourceActive(reader, resources) || !readerWin || !viewerWin) {
        return;
      }
      this.watchViews(reader, resources);
      this.applyStyle(reader, resources);
      const tools = readerWin.document.querySelector(".center.tools");
      // Without a toolbar the reader is still starting and will report it once rendered.
      if (!tools || tools.querySelector(".pdf-styles")) {
        return;
      }
      const button = ztoolkit.UI.appendElement({
        enableElementRecord: false,
        tag: "div",
        classList: ["toolbar-button", "toolbar-dropdown-button", "pdf-styles"],
        attributes: {
          title: getString("ui-select-pdf-style")
        },
        properties: {
          innerHTML: `<svg viewBox="0 0 1024 1024" xmlns="http://www.w3.org/2000/svg" width="16" height="16" fill="rgba(239, 74, 74)"><path d="M881.777778 765.155556c-76.8-5.688889-150.755556-34.133333-210.488889-85.333334-116.622222 25.6-227.555556 62.577778-338.488889 108.088889-88.177778 156.444444-170.666667 236.088889-241.777778 236.088889-14.222222 0-31.288889-2.844444-42.666666-11.377778C17.066667 998.4 0 967.111111 0 935.822222c0-25.6 5.688889-96.711111 275.911111-213.333333 62.577778-113.777778 110.933333-230.4 150.755556-352.711111-34.133333-68.266667-108.088889-236.088889-56.888889-321.422222C386.844444 17.066667 420.977778 0 457.955556 2.844444c28.444444 0 56.888889 14.222222 73.955555 36.977778 36.977778 51.2 34.133333 159.288889-14.222222 318.577778 45.511111 85.333333 105.244444 162.133333 176.355555 227.555556 59.733333-11.377778 119.466667-19.911111 179.2-19.911112 133.688889 2.844444 153.6 65.422222 150.755556 102.4 0 96.711111-93.866667 96.711111-142.222222 96.711112zM85.333333 941.511111l8.533334-2.844444c39.822222-14.222222 71.111111-42.666667 93.866666-79.644445-42.666667 17.066667-76.8 45.511111-102.4 82.488889z m378.311111-853.333333H455.111111c-2.844444 0-8.533333 0-11.377778 2.844444-11.377778 48.355556-2.844444 99.555556 17.066667 145.066667 17.066667-48.355556 17.066667-99.555556 2.844444-147.911111z m19.911112 412.444444l-2.844445 5.688889-2.844444-2.844444c-25.6 65.422222-54.044444 130.844444-85.333334 193.422222l5.688889-2.844445v5.688889c62.577778-22.755556 130.844444-42.666667 193.422222-56.888889l-2.844444-2.844444h8.533333c-42.666667-42.666667-82.488889-91.022222-113.777777-139.377778z m386.844444 150.755556c-25.6 0-48.355556 0-73.955556 5.688889 28.444444 14.222222 56.888889 19.911111 85.333334 22.755555 19.911111 2.844444 39.822222 0 56.888889-5.688889 0-8.533333-11.377778-22.755556-68.266667-22.755555z"></path></svg><svg xmlns="http://www.w3.org/2000/svg" width="8" height="8" fill="none"><path fill="currentColor" d="m0 2.707 4 4 4-4L7.293 2 4 5.293.707 2z"></path></svg>`
        }
      }, tools);
      resources.buttons.add(button);
      button.addEventListener("click", () => {
        if (!this.isReaderResourceActive(reader, resources)) {
          return;
        }
        const pdfStyles = loadPDFStyles();
        const menupopup = ztoolkit.UI.appendElement({
          enableElementRecord: false,
          tag: "menupopup",
          id: "pdf-style-menupopup",
          namespace: "xul",
          children: []
        }, reader._popupset);
        const popupTimers = new Set<number>();
        const closePopup = ownTemporaryMenuPopup(menupopup, () => {
          for (const timer of popupTimers) {
            getTimers().clearTimeout(timer);
            resources.timers.delete(timer);
          }
          popupTimers.clear();
          resources.menuPopupCleanups.delete(closePopup);
        });
        resources.menuPopupCleanups.add(closePopup);
        for (const style of pdfStyles) {
          const menuitem = ztoolkit.UI.appendElement({
            enableElementRecord: false,
            tag: "menuitem",
            attributes: {
              label: style.name
            },
            styles: {
              backgroundColor: style.selected ? "#0078d7" : "",
              color: style.selected ? "#fff" : ""
            }
          }, menupopup);
          menuitem.addEventListener("command", () => {
            if (!this.isReaderResourceActive(reader, resources)) {
              return;
            }
            const selected = !style.selected;
            pdfStyles.forEach(e => e.selected = false);
            style.selected = selected;
            savePDFStyles(pdfStyles);
            this.applyStyleToAllReaders();
          });
          let timer;
          menuitem.addEventListener("mousedown", () => {
            if (timer !== undefined) {
              getTimers().clearTimeout(timer);
              resources.timers.delete(timer);
              popupTimers.delete(timer);
            }
            timer = getTimers().setTimeout(() => {
              resources.timers.delete(timer);
              popupTimers.delete(timer);
              timer = undefined;
              if (!this.isReaderResourceActive(reader, resources)) {
                return;
              }
              // With the menu gone, releasing the button cannot also toggle the style.
              closePopup();
              addUpdatePref(style);
            }, 1000);
            resources.timers.add(timer);
            popupTimers.add(timer);
          });
          menuitem.addEventListener("mouseup", () => {
            if (timer !== undefined) {
              getTimers().clearTimeout(timer);
              resources.timers.delete(timer);
              popupTimers.delete(timer);
              timer = undefined;
            }
          });
        }
        const addButton = ztoolkit.UI.appendElement({
          enableElementRecord: false,
          tag: "menuitem",
          attributes: {
            label: "🎨"
          }
        }, menupopup);
        addButton.addEventListener("command", () => {
          if (!this.isReaderResourceActive(reader, resources)) {
            return;
          }
          addUpdatePref();
        });
        try {
          menupopup.openPopup(button, "after_start", 0, 0, false, false);
        } catch (error) {
          closePopup();
          throw error;
        }
      });
    }
  };

