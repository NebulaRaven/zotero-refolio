import type { TagElementProps } from "zotero-plugin-toolkit";
import { getString } from "../../utils/locale.ts";
import { config } from "../../config.ts";
import { removeElementsExcept } from "../../utils/dom.ts";
import { buildMenuPopup } from "../../platform/zotero/menu.ts";
import { reconcileReaderToolbarAfterInitialization } from "./readerToolbarLifecycle.ts";
import { getReaderInstances,getReaderOuterDocument,unregisterReaderEventListenersByPluginID } from "../../utils/reader.ts";
import { getTimers } from "../../utils/timers.ts";
import { takeStaleOwnedEntries } from "./readerResourceLifecycle.ts";
import { registerNotify } from "../../platform/zotero/notifier.ts";

  function highlightPosition(item: Zotero.Item) {
    const position = JSON.parse(item.annotationPosition);
    if (!Number.isSafeInteger(position?.pageIndex) || position.pageIndex < 0
        || position.nextPageRects != null || !Array.isArray(position.rects) || !position.rects.length
        || !position.rects.every(rect => Array.isArray(rect) && rect.length === 4 && rect.every(Number.isFinite)
          && rect[0] < rect[2] && rect[1] < rect[3])) return;
    return position;
  }

  function prepareHighlightMerge(reader, keys: string[]) {
    const attachment: Zotero.Item = reader._item;
    const manager = reader._internalReader?._annotationManager;
    if (!attachment?.isPDFAttachment() || attachment.deleted || reader._isReadOnly?.()
        || reader._internalReader?._state?.readOnly || keys[0] === keys[1]
        || manager?._savingInProgress || keys.some(key => manager?._unsavedAnnotations?.has(key))) return;
    const highlights: { item: Zotero.Item; position: { pageIndex: number; rects: number[][] } }[] = [];
    for (const key of keys) {
      const item = Zotero.Items.getByLibraryAndKey(attachment.libraryID, key);
      if (!item || item.parentID !== attachment.id || item.deleted || !item.isAnnotation()
          || item.annotationType !== "highlight" || item.annotationIsExternal || !item.isEditable()) return;
      const position = highlightPosition(item);
      if (!position) return;
      highlights.push({ item, position });
    }
    const [first, second] = highlights.sort((a, b) => a.position.pageIndex - b.position.pageIndex);
    if (second.position.pageIndex !== first.position.pageIndex + 1 || !second.item.isEditable("erase")
        || first.item.annotationColor !== second.item.annotationColor
        || first.item.annotationAuthorName !== second.item.annotationAuthorName
        || Object.keys(second.item.getRelations()).length) return;
    const position = JSON.stringify({ ...first.position, nextPageRects: second.position.rects });
    if (position.length > Zotero.Annotations.ANNOTATION_POSITION_MAX_SIZE) return;
    return { retained: first.item, removed: second.item, position };
  }

  export function mergeAnnotations() {
    let active = true;
    const handler = event => {
      const { reader, params, append } = event;
      if (!active || params.ids?.length !== 2) return;
      const keys = Array.from<string>(params.ids);
      try {
        if (!prepareHighlightMerge(reader, keys)) return;
      } catch (error) {
        ztoolkit.log("Could not read the selected highlights", error);
        return;
      }
      append({
        label: getString("merge"),
        async onCommand() {
          if (!active) return;
          const changed: Zotero.Item[] = [];
          try {
            await Zotero.DB.executeTransaction(async () => {
              if (!active) return;
              // Recheck after waiting for the transaction. The items can change while the menu is open.
              const merge = prepareHighlightMerge(reader, keys);
              if (!merge) throw new Error("Selected highlights can no longer be merged");
              const { retained, removed, position } = merge;
              changed.push(retained, removed);
              retained.annotationPosition = position;
              retained.annotationText = [retained.annotationText, removed.annotationText].filter(Boolean).join(" ");
              retained.annotationComment = [retained.annotationComment, removed.annotationComment].filter(Boolean).join("\n");
              for (const { tag, type } of removed.getTags()) {
                if (!type || !retained.hasTag(tag)) retained.addTag(tag, type);
              }
              if (await retained.save() === false || await removed.erase() === false) {
                throw new Error("Zotero did not complete the highlight merge");
              }
            });
          } catch (error) {
            ztoolkit.log("Failed to merge highlights", error);
            // The DB rolled back, but Zotero also caches the modified objects.
            for (const item of changed) {
              try {
                await item.reload(["primaryData", "annotation", "annotationDeferred", "tags"], true);
              } catch (reloadError) {
                ztoolkit.log("Failed to reload highlight after rollback", reloadError);
              }
            }
            window.alert(getString("ui-error-merge-highlights"));
          }
        }
      });
    };
    Zotero.Reader.registerEventListener("createAnnotationContextMenu", handler, config.addonID);
    return () => {
      if (!active) {
        return;
      }
      active = false;
      Zotero.Reader.unregisterEventListener("createAnnotationContextMenu", handler);
    };
  }
  export function registerAttachmentVersionSwitch() {
    const buttons = new Map();
    const pendingReaders = new WeakSet();
    const reconcileTimers = new Map();
    let active = true;
    const removeButtons = doc => {
      removeElementsExcept(doc.querySelectorAll("#pdf-version-button"));
      buttons.delete(doc);
    };
    const renderButton = (reader, doc) => {
      if (!active) {
        return false;
      }
      const id = "pdf-version-button";
      const toolbarEnd = doc.querySelector("#reader-ui .toolbar .end");
      if (!toolbarEnd) {
        return false;
      }
      const existing = buttons.get(doc);
      if (existing?.reader === reader && existing.button.isConnected && toolbarEnd.contains(existing.button)) {
        removeElementsExcept(doc.querySelectorAll(`#${id}`), existing.button);
        return true;
      }
      removeButtons(doc);
      let attItems: Zotero.Item[] = [];
      const button = ztoolkit.UI.appendElement({
        enableElementRecord: false,
        namespace: "html",
        tag: "button",
        id,
        classList: ["toolbar-button", "toolbar-dropdown-button", `${config.addonRef}-reader-button`],
        styles: {
          width: "fit-content",
          padding: "0 5px"
        },
        properties: {
          tabIndex: -1,
          title: getString("ui-feature-reader-attachmentVersionSwitch"),
          innerHTML: `<span id="number" style="margin-right: 3px;text-wrap: nowrap;overflow:hidden;text-overflow: ellipsis;">${getString("reader-attachment-versions", {
            args: {
              count: "-"
            }
          })}</span>
    <svg xmlns="http://www.w3.org/2000/svg" width="8" height="8" fill="none"><path fill="currentColor" d="m0 2.707 4 4 4-4L7.293 2 4 5.293.707 2z"></path></svg>`
        },
        listeners: [{
          type: "click",
          listener: async () => {
            if (!active) {
              return;
            }
            await updateAttachmentItems();
            if (!active) {
              return;
            }
            const children: TagElementProps[] = [];
            for (const attItem of attItems) {
              children.push({
                tag: "menuitem",
                attributes: {
                  label: attItem.getDisplayTitle(),
                  type: "checkbox",
                  // Zotero 11 takes any value of the attribute, even "false", as checked.
                  checked: attItem.id == reader._item.id ? "true" : undefined,
                  tooltiptext: attItem.attachmentReaderType + "\n" + attItem.getDisplayTitle()
                },
                listeners: [{
                  type: "command",
                  listener: async () => {
                    if (attItem.id == reader._item.id) {
                      return;
                    }
                    // The current reader closes last, because a window closes with its only tab.
                    if (!reader.tabID) {
                      await Zotero.Reader.open(attItem.id, undefined, {
                        openInWindow: true
                      });
                      reader.close();
                      return;
                    }
                    const tabs = reader._window.Zotero_Tabs;
                    const { tabIndex } = tabs._getTab(reader.tabID);
                    await Zotero.Reader.open(attItem.id, undefined, {
                      window: reader._window
                    });
                    reader.close();
                    tabs.move(tabs.getTabIDByItemID(attItem.id), tabIndex);
                  }
                }]
              });
            }
            buildMenuPopup({
              node: button
            }, children);
          }
        }]
      }, toolbarEnd);
      buttons.set(doc, {
        button,
        reader
      });
      const updateAttachmentItems = async () => {
        const toplevelItem = reader._item.parentItem;
        if (!toplevelItem) {
          return;
        }
        const found: Zotero.Item[] = [];
        const ids = toplevelItem.getAttachments(false);
        for (const attachmentID of ids) {
          if (!active) {
            return;
          }
          const attItem = await Zotero.Items.getAsync(attachmentID);
          if (!active) {
            return;
          }
          const exist = attItem && (attItem.isPDFAttachment() || attItem.isSnapshotAttachment()) && (await attItem.fileExists());
          if (exist) {
            found.push(attItem);
          }
        }
        if (!active) {
          return;
        }
        attItems = found;
        const span = button.querySelector("#number");
        if (!span) {
          return;
        }
        span.textContent = getString("reader-attachment-versions", {
          args: {
            count: attItems.length
          }
        });
      };
      updateAttachmentItems();
      return true;
    };
    const toolbarHandler = ({
      doc,
      reader
    }) => {
      renderButton(reader, doc);
    };
    const reconcileReader = reader => {
      if (!active || pendingReaders.has(reader)) {
        return;
      }
      pendingReaders.add(reader);
      reconcileReaderToolbarAfterInitialization(reader, () => active, getReaderOuterDocument, renderButton).finally(() => pendingReaders.delete(reader));
    };
    const reconcileReaders = () => {
      if (!active) {
        return;
      }
      const readers = getReaderInstances();
      try {
        const selectedReader = Zotero.Reader.getByTabID(Zotero_Tabs.selectedID);
        if (selectedReader && !readers.includes(selectedReader)) {
          readers.push(selectedReader);
        }
      } catch {}
      for (const [doc] of takeStaleOwnedEntries(buttons, readers, (_doc, entry) => entry.reader)) {
        try {
          removeButtons(doc);
        } catch {}
      }
      for (const reader of readers) {
        reconcileReader(reader);
      }
    };
    const scheduleReconcile = delay => {
      if (reconcileTimers.has(delay)) {
        return;
      }
      const timer = getTimers().setTimeout(() => {
        reconcileTimers.delete(delay);
        reconcileReaders();
      }, delay);
      reconcileTimers.set(delay, timer);
    };
    unregisterReaderEventListenersByPluginID(config.addonRef);
    Zotero.Reader.registerEventListener("renderToolbar", toolbarHandler, config.addonID);
    const unregisterTabNotifier = registerNotify(["tab"], async () => {
      reconcileReaders();
      scheduleReconcile(100);
    });
    reconcileReaders();
    for (const delay of [100, 500, 1500]) {
      scheduleReconcile(delay);
    }
    return () => {
      active = false;
      unregisterTabNotifier();
      Zotero.Reader.unregisterEventListener("renderToolbar", toolbarHandler);
      for (const timer of reconcileTimers.values()) {
        getTimers().clearTimeout(timer);
      }
      reconcileTimers.clear();
      for (const doc of buttons.keys()) {
        try {
          removeButtons(doc);
        } catch {}
      }
      buttons.clear();
    };
  }

