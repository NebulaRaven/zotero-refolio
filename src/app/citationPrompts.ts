import { spCitationUpdatedItems, spFetchCitationRelations } from "./citations.ts";
import { spNormalizeDOI } from "../core/graph.ts";
import { getPref } from "../upstream/utils/prefs.ts";
// SPDX-License-Identifier: AGPL-3.0-or-later
const promptingLibraries = new Set<number>();

export async function spPromptEmptyCitationGraph(libraryID: number, isCurrent: () => boolean) {
  const library = Zotero.Libraries.get(libraryID);
  if (promptingLibraries.has(libraryID) || !isCurrent() || !library || !library.editable || getPref("citations.onEmpty") === "skip") return;
  // Check DOI availability, cache state and edges together when the query reaches the front of the queue.
  promptingLibraries.add(libraryID);
  try { await spFetchCitationRelations({ libraryID, reason: "empty", isCurrent }); }
  finally { promptingLibraries.delete(libraryID); }
}

export function spRegisterCitationUpdates() {
  const pending = new Map<number, Set<number>>();
  const awaitingDOI = new Set<number>();
  const checking = new Map<number, string>();
  // The notifier outlives any one main window, including the window open at startup.
  const timers = ChromeUtils.importESModule("resource://gre/modules/Timer.sys.mjs");
  let timer: number | undefined, active = true, flushing = false;
  const enabled = () => active && addon.data.alive && getPref("enable") !== false && getPref("function.citationGraph.enable") !== false;
  const queue = (item: Zotero.Item) => {
    awaitingDOI.delete(item.id);
    if (!pending.has(item.libraryID)) pending.set(item.libraryID, new Set());
    pending.get(item.libraryID)!.add(item.id);
  };
  const flush = async () => {
    timer = undefined;
    if (flushing || !enabled()) return;
    flushing = true;
    const batches = [...pending]; pending.clear();
    try {
      for (const [libraryID, itemIDs] of batches) {
        if (!enabled()) return;
        try {
          await spFetchCitationRelations({
            libraryID, itemIDs: [...itemIDs], reason: "added", isCurrent: enabled,
            onAddedDOI: (id, doi) => checking.set(id, doi)
          });
        } catch (error) { Zotero.logError(error); }
        if (!enabled()) return;
        // Only revisit this batch's new papers. The DOI may have disappeared or
        // been replaced while the HTTP request or the database transaction waited.
        for (const [id, checked] of checking) {
          const item = Zotero.Items.get(id);
          if (!item || item.deleted || !item.isEditable()) continue;
          const current = spNormalizeDOI(item.getField("DOI"));
          if (current && current === checked) continue;
          spCitationUpdatedItems.delete(id);
          if (current) queue(item);
          else awaitingDOI.add(id);
        }
        checking.clear();
      }
    } finally {
      checking.clear();
      flushing = false;
      if (pending.size && enabled()) {
        if (timer !== undefined) timers.clearTimeout(timer);
        timer = timers.setTimeout(flush, 1500);
      }
    }
  };
  const observer = Zotero.Notifier.registerObserver({
    notify(event, _type, ids) {
      if (!enabled() || !["add", "modify", "delete"].includes(event)) return;
      for (const id of ids.map(Number)) {
        if (event === "delete") {
          checking.delete(id); awaitingDOI.delete(id); for (const batch of pending.values()) batch.delete(id); continue;
        }
        if (event === "modify" && !awaitingDOI.has(id)) continue;
        const item = Zotero.Items.get(id);
        if (!item || !item.isRegularItem() || item.deleted || !item.isEditable()) continue;
        if (!spNormalizeDOI(item.getField("DOI"))) { awaitingDOI.add(id); continue; }
        queue(item);
      }
      if (pending.size) {
        if (timer !== undefined) timers.clearTimeout(timer);
        timer = timers.setTimeout(flush, 1500);
      }
    }
  }, ["item"], "refolio-citation-updates");
  return () => {
    active = false;
    if (timer !== undefined) timers.clearTimeout(timer);
    Zotero.Notifier.unregisterObserver(observer);
    pending.clear(); checking.clear(); awaitingDOI.clear(); promptingLibraries.clear();
  };
}
