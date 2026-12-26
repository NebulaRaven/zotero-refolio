// SPDX-License-Identifier: AGPL-3.0-or-later
import { compareCitations } from "../core/citationAnalysis.ts";
import { getString, getErrorMessage } from "../upstream/utils/locale.ts";
import { spCitationLibraryItems, spGetCitationGraph, spGetCitationReferences } from "./citations.ts";
import { spElement } from "./ui.ts";
import type { GraphView } from "../upstream/features/collections/graphView.ts";

export function spBuildCitationAnalysis(view: GraphView, container: HTMLElement, closeEditor: () => void) {
  const create = spElement.bind(null, container.ownerDocument);
  const actions = container.querySelector(".sp-graph-actions")!;
  const button = create("button", actions, getString("ui-analysis"));
  button.type = "button";
  const panel = create("div", container);
  panel.className = "sp-analysis";
  panel.hidden = true;
  let generation = 0;
  let selected = "";
  let comparison: { source: number; libraryID: number; target?: number } | undefined;
  const selection = () => (view.libraryView?.itemsView ?? ZoteroPane).getSelectedItems()
    .filter((item: Zotero.Item) => item.isRegularItem?.() && !item.deleted);
  const signature = () => selection().map(item => item.id).join(",");
  const close = () => {
    generation++;
    comparison = undefined;
    button.setAttribute("aria-expanded", "false");
    panel.hidden = true;
    panel.replaceChildren();
  };
  const run = async (source: number, libraryID: number, target?: number) => {
    comparison = { source, libraryID, target };
    const own = ++generation;
    const current = () => view.active && own === generation && selected === signature();
    panel.replaceChildren();
    try {
      const items = await spCitationLibraryItems(libraryID);
      if (!current()) return;
      const references = await spGetCitationReferences();
      const graph = await spGetCitationGraph(items, references);
      if (!current()) return;
      const result = compareCitations(items, graph.citationEdges, references, source, target);
      const byID = new Map(items.map(item => [item.id, item]));
      const title = (id: number) => byID.get(id)?.getDisplayTitle() || byID.get(id)?.key || String(id);
      const action = (parent: HTMLElement, text: string, click: () => void) => {
        const node = create("button", parent, text);
        node.type = "button";
        node.addEventListener("click", click);
      };
      const paper = (parent: HTMLElement, id: number) => action(parent, title(id), () => {
        const pane = view.libraryView ?? ZoteroPane;
        void Promise.resolve(pane.selectItems([id])).catch(error => { view.status.textContent = getErrorMessage(error); });
      });
      const heading = create("div", panel);
      paper(heading, source);
      if (target !== undefined) {
        action(heading, getString("ui-swap-direction"), () => void run(target, libraryID, source));
        paper(heading, target);
      }
      create("p", panel, getString("ui-analysis-coverage", { args: { missing: result.missing, total: items.length } }));
      if (target !== undefined) {
        create("strong", panel, getString("ui-analysis-path"));
        const path = create("div", panel);
        if (!result.path.length) path.textContent = getString("ui-analysis-disconnected");
        result.path.forEach((id, index) => {
          if (index) create("span", path, " → ");
          paper(path, id);
        });
        create("strong", panel, getString("ui-analysis-common", { args: { count: result.common.length } }));
        const common = create("ol", panel);
        for (const ref of result.common) {
          const row = create("li", common);
          const id = result.labels.get(ref);
          if (id !== undefined) paper(row, id);
          else row.textContent = ref;
        }
      }
      create("strong", panel, getString("ui-analysis-coupling", { args: { count: result.coupled.length } }));
      const list = create("ol", panel);
      for (const match of result.coupled.slice(0, 20)) {
        const row = create("li", list);
        action(row, match.count + " · " + title(match.id), () => void run(source, libraryID, match.id));
      }
      panel.scrollTop = 0;
    } catch (error) {
      if (current()) panel.textContent = getErrorMessage(error);
    }
  };
  button.addEventListener("click", () => {
    if (!panel.hidden) return close();
    closeEditor();
    selected = signature();
    panel.hidden = false;
    button.setAttribute("aria-expanded", "true");
    const items = selection();
    if (!items.length || items.length > 2 || items[0].libraryID !== items.at(-1)?.libraryID) {
      panel.textContent = getString("ui-analysis-selection");
      return;
    }
    return run(items[0].id, items[0].libraryID, items[1]?.id);
  });
  return {
    close,
    refresh() {
      if (comparison) return run(comparison.source, comparison.libraryID, comparison.target);
    },
    sync() {
      button.hidden = view.mode !== "citations";
      if (!panel.hidden && (button.hidden || selected !== signature())) close();
    }
  };
}
