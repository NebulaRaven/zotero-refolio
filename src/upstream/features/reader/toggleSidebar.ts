import { getPref } from "../../utils/prefs.ts";
import { registerShortcut } from "../../utils/base.ts";
import { shouldIgnoreSidebarShortcut } from "./sidebarShortcut.ts";
import { config } from "../../config.ts";
import { getString } from "../../utils/locale.ts";
import { getWindowReader } from "../../utils/reader.ts";
  /** Zotero 10 has no library views; its window holds the only library. */
  function toggleSplitter(win, libraryView: _ZoteroTypes.LibraryView | undefined, id: string) {
    const splitter = (libraryView ? libraryView.getElement(id) : win.document.querySelector(`#${id}`))!;
    splitter.setAttribute("state", splitter.getAttribute("state") == "collapsed" ? "" : "collapsed");
  }
  function toggleLeft(win, libraryView = win.ZoteroPane?.libraryView) {
    if (win.Zotero_Tabs?.selectedType === "library") {
      toggleSplitter(win, libraryView, "zotero-collections-splitter");
    } else {
      // A note tab has no left pane.
      getWindowReader(win)?._iframeWindow?.document.querySelector<HTMLElement>("#sidebarToggle")?.click();
    }
  }
  function toggleRight(win, libraryView = win.ZoteroPane?.libraryView) {
    if (win.Zotero_Tabs?.selectedType === "library") {
      toggleSplitter(win, libraryView, "zotero-items-splitter");
    } else {
      // The toggle buttons in reader and note tabs do the same.
      win.ZoteroContextPane?.togglePane();
    }
  }
  /** Keys pressed in any window arrive here, so the shortcuts are registered once and act on the window of the key. */
  export function registerSidebarShortcuts() {
    const register = (key: string, toggle: (win) => void) => registerShortcut(key, event => {
      if (!shouldIgnoreSidebarShortcut(event)) {
        toggle(event.view.browsingContext.topChromeWindow);
      }
    });
    const releases = [
      register("toogleSidebar.left.shortcut", win => toggleLeft(win)),
      register("toogleSidebar.right.shortcut", win => toggleRight(win))
    ];
    return () => releases.forEach(release => release());
  }
  export class ToggleSidebar {
    declare cleanups: Array<() => void | Promise<void>>;
    declare destroyed: boolean;

    declare libraryView: _ZoteroTypes.LibraryView | undefined;
    constructor(libraryView?: _ZoteroTypes.LibraryView) {
      this.libraryView = libraryView;
      this.cleanups = [];
      this.destroyed = false;
      this.registerButtons();
    }
    /**
     * 注册主界面左右按钮
     */
    registerButtons() {
      const hbox = (this.libraryView ? this.libraryView.getElement("zotero-items-toolbar") : document.querySelector("#zotero-items-toolbar"));
      const firstChild = hbox?.firstElementChild;
      if (!firstChild) {
        return;
      }
      const leftKey = getPref(`toogleSidebar.left.shortcut`);
      const rightKey = getPref(`toogleSidebar.right.shortcut`);
      const buttonStyles = {
        display: "flex",
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "center",
        flex: "0 0 28px",
        width: "28px",
        height: "28px",
        minWidth: "28px",
        margin: "0",
        padding: "0 4px",
        boxSizing: "border-box",
        MozContextProperties: "fill, stroke"
      };
      const buttonContainer = ztoolkit.UI.insertElementBefore({
        namespace: "xul",
        tag: "hbox",
        classList: ["zotero-style-toolbar-button"],
        attributes: {
          orient: "horizontal",
          align: "center"
        },
        // Establish layout before the packaged stylesheet loads later in startup.
        styles: {
          display: "flex",
          flexDirection: "row",
          flex: "0 0 auto",
          alignSelf: "center",
          width: "56px",
          height: "28px"
        }
      }, firstChild);
      const divider = ztoolkit.UI.insertElementBefore({
        tag: "div",
        classList: ["vertical-divider"]
      }, buttonContainer);
      ztoolkit.UI.appendElement({
        namespace: "xul",
        tag: "toolbarbutton",
        id: `${config.addonRef}-left`,
        classList: ["zotero-tb-button", "zotero-style-sidebar-button"],
        styles: buttonStyles,
        attributes: {
          tooltiptext: `${getString("toggleSidebar")} (${leftKey})`,
          type: "button"
        },
        children: [{
          namespace: "xul",
          tag: "image",
          classList: ["toolbarbutton-icon"],
          attributes: {
            src: `chrome://${config.addonRef}/content/icons/sidebar-toggle.svg`
          },
          styles: {
            width: "20px",
            height: "20px",
            flex: "0 0 20px",
            fill: "currentColor"
          }
        }],
        listeners: [{
          type: "command",
          listener: async () => {
            if (this.destroyed) {
              return;
            }
            toggleLeft(hbox.ownerDocument.defaultView, this.libraryView);
          }
        }]
      }, buttonContainer);
      ztoolkit.UI.appendElement({
        namespace: "xul",
        tag: "toolbarbutton",
        id: `${config.addonRef}-right`,
        classList: ["zotero-tb-button", "zotero-style-sidebar-button"],
        styles: buttonStyles,
        attributes: {
          tooltiptext: `${getString("toggleSidebar")} (${rightKey})`,
          type: "button"
        },
        children: [{
          namespace: "xul",
          tag: "image",
          classList: ["toolbarbutton-icon"],
          attributes: {
            src: `chrome://${config.addonRef}/content/icons/sidebar-chevron.svg`
          },
          styles: {
            width: "20px",
            height: "20px",
            flex: "0 0 20px",
            stroke: "currentColor"
          }
        }],
        listeners: [{
          type: "command",
          listener: async () => {
            if (this.destroyed) {
              return;
            }
            toggleRight(hbox.ownerDocument.defaultView, this.libraryView);
          }
        }]
      }, buttonContainer);
      this.cleanups.push(() => {
        buttonContainer?.remove();
        divider?.remove();
      });
    }
    destroy() {
      if (this.destroyed) {
        return;
      }
      this.destroyed = true;
      for (const cleanup of this.cleanups.splice(0).reverse()) {
        cleanup();
      }
    }
  };