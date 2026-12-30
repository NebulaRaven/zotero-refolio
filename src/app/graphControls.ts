import { getString, getErrorMessage } from "../upstream/utils/locale.ts";
import { spElement,spLoadUIStyles,spSelect,spSelectOptions } from "./ui.ts";
import { spCancelCitationUpdate, spFetchCitationRelations, spObserveCitationUpdate, spUnfinishedCitationLibraries } from "./citations.ts";
import { spBuildCitationAnalysis } from "./citationAnalysis.ts";
import { getPref,setPref } from "../upstream/utils/prefs.ts";
import { spFilterGraph, spNormalizeDOI } from "../core/graph.ts";
import { spBuildGenealogyControls } from "./genealogy.ts";
import { spBuildManualCitationControls } from "./manualCitations.ts";
// SPDX-License-Identifier: AGPL-3.0-or-later
/** The view a graph opens with: the default from the settings, else the last one chosen, else the first available. */
export function spInitialGraphMode(modes: string[]): string | undefined {
  return [getPref("graphView.defaultMode"), getPref("graphView.mode"), ...modes].find(mode => modes.includes(mode));
}
export function spBuildGraphControls(view, container) {
  const doc = container.ownerDocument;
  const create = spElement.bind(null, doc);
  spLoadUIStyles(container);
  container.classList.add("sp-graph");
  const toolbar = create("div", container); toolbar.className = "sp-graph-toolbar";
  const modes = create("div", toolbar); modes.className = "sp-graph-modes";
  modes.setAttribute("role", "tablist"); modes.setAttribute("aria-label", getString("ui-graph-views"));
  const labels: Record<string, string> = { note: "ui-mode-notes", author: "ui-mode-authors", tag: "ui-mode-tags", citations: "ui-mode-citations", genealogy: "ui-mode-genealogy" };
  const modeButtons = new Map();
  const run = async fn => { try { await fn(); } catch (error) { if (view.active) view.status.textContent = getErrorMessage(error); } };
  for (const mode of Object.keys(view.modeFunction)) {
    const button = create("button", modes, getString(labels[mode])); button.type = "button";
    button.className = "option"; button.dataset.mode = mode; button.setAttribute("role", "tab");
    button.addEventListener("click", () => run(async () => {
      if (!view.active) return;
      const entering = view.mode !== mode;
      view.cancelGenealogy?.();
      view.mode = mode; setPref("graphView.mode", mode);
      view.syncControls(); await view.refreshGraphView(); view.setTheme();
      if (mode === "citations" && entering) await view.promptForCitationRelations();
      if (mode === "genealogy") view.schedule(() => view.fitGraph(), 150);
    }));
    modeButtons.set(mode, button);
  }
  const actions = create("div", container); actions.className = "sp-graph-actions";
  actions.setAttribute("role", "toolbar"); actions.setAttribute("aria-label", getString("ui-graph-actions"));
  let fetchCitations, addCitation, manageCitations, updateScope;
  if (view.modeFunction.citations) {
    updateScope = create("label", actions, getString("ui-citations-update-scope"));
    const range = spSelect(doc, updateScope);
    range.setAttribute("aria-label", getString("ui-citations-update-scope"));
    spSelectOptions(range, [
      ["selected", getString("ui-selected-items")], ["view", getString("ui-current-view")],
      ["library", getString("ui-citations-whole-library")], ["resume", getString("ui-citations-resume")]
    ]);
    fetchCitations = create("button", actions, getString("ui-fetch-citations")); fetchCitations.type = "button";
    fetchCitations.addEventListener("click", () => run(async () => {
      if (fetchCitations.disabled) return;
      fetchCitations.disabled = true;
      const scope = range.value === "view" || range.value === "library" || range.value === "resume" ? range.value : "selected";
      try {
        const rows: Zotero.Item[] | undefined = scope === "selected" ? view.itemsView.getSelectedItems() : scope === "view" ? view.itemsView.getSortedItems() : undefined;
        const papers = rows?.filter(item => item.isRegularItem?.() && !item.deleted && spNormalizeDOI(item.getField("DOI")));
        // An update covers one library, so papers from several libraries are updated and confirmed library by library.
        const found = papers ? [...new Set(papers.map(item => item.libraryID))]
          : scope === "resume" ? await spUnfinishedCitationLibraries(view.libraryIDs) : view.libraryIDs;
        const libraryIDs: number[] = found.length ? found : view.libraryIDs.slice(0, 1);
        if (!libraryIDs.length) throw new Error("ui-error-citations-read-only");
        const errors: unknown[] = [];
        for (const libraryID of libraryIDs) {
          try {
            // The papers were chosen with the click, so another selection on the left does not drop the remaining libraries.
            const result = await spFetchCitationRelations({ libraryID, itemIDs: papers?.filter(item => item.libraryID === libraryID).map(item => item.id), scope,
              isCurrent: () => view.active });
            if (result === "paused") break;
          } catch (error) { errors.push(error); }
        }
        // A read-only library does not keep the others from being updated.
        if (errors.length) throw errors[0];
      }
      finally { if (view.active) fetchCitations.disabled = false; }
    }));
    const cancel = create("button", actions, getString("ui-citations-pause")); cancel.type = "button";
    cancel.addEventListener("click", spCancelCitationUpdate);
    view.cleanups.push(spObserveCitationUpdate((active, library) => {
      if (active) cancel.textContent = getString("ui-citations-pause") + " · " + library;
      cancel.hidden = !active;
      fetchCitations.disabled = range.disabled = active;
    }));
    addCitation = create("button", actions, getString("ui-add-citation")); addCitation.type = "button";
    addCitation.addEventListener("click", () => run(() => { citationAnalysis!.close(); return manualCitations!.open(); }));
    manageCitations = create("button", actions, getString("ui-citations-manage")); manageCitations.type = "button";
    manageCitations.addEventListener("click", () => run(() => { citationAnalysis!.close(); return manualCitations!.manage(); }));
  }
  const fit = create("button", actions, getString("ui-fit")); fit.type = "button";
  fit.addEventListener("click", () => view.fitGraph());
  const manualCitations = view.modeFunction.citations ? spBuildManualCitationControls(view, container) : undefined;
  const citationAnalysis = manualCitations ? spBuildCitationAnalysis(view, container, manualCitations.close) : undefined;
  const filters = create("div", container); filters.className = "sp-graph-filters";
  const select = (label, choices) => {
    const row = create("label", filters, label); const input = spSelect(doc, row);
    input.setAttribute("aria-label", label);
    spSelectOptions(input, choices);
    return input;
  };
  const scope = select(getString("ui-scope"), [["selected", getString("ui-selected-items")], ["all", getString("ui-current-view")]]);
  const depth = select(getString("ui-depth"), [["1", "1"], ["2", "2"]]);
  const expand = create("button", filters, getString("ui-expand-one-level")); expand.type = "button";
  const minYear = create("input", create("label", filters, getString("ui-year"))); minYear.type = "number"; minYear.placeholder = getString("ui-from"); minYear.setAttribute("aria-label", getString("ui-from-year"));
  const maxYear = create("input", create("label", filters, "–")); maxYear.type = "number"; maxYear.placeholder = getString("ui-to"); maxYear.setAttribute("aria-label", getString("ui-to-year"));
  const isolatedLabel = create("label", filters, getString("ui-hide-isolated")); const isolated = create("input", isolatedLabel); isolated.type = "checkbox";
  isolatedLabel.prepend(isolated);
  const refresh = create("button", filters, getString("ui-refresh")); refresh.type = "button";
  const sync = () => {
    for (const [mode, button] of modeButtons) button.hidden = getPref(`graphView.modes.${mode}`) === false;
    // Every library tab and window keeps the view chosen in it.
    const shown = [...modeButtons.keys()].filter(mode => !modeButtons.get(mode).hidden);
    if (!shown.includes(view.mode)) view.mode = spInitialGraphMode(shown);
    for (const [mode, button] of modeButtons) {
      button.setAttribute("aria-selected", String(mode === view.mode)); button.tabIndex = mode === view.mode ? 0 : -1;
    }
    const literature = view.mode && view.mode !== "genealogy"; filters.hidden = !literature;
    if (fetchCitations) updateScope.hidden = fetchCitations.hidden = addCitation.hidden = manageCitations.hidden = view.mode !== "citations";
    fit.disabled = !view.mode;
    manualCitations?.sync();
    citationAnalysis?.sync();
    scope.value = getPref("graphView.scope") || "selected"; depth.value = getPref("graphView.depth") || "1";
    // The graph also refreshes in the background, which must not discard a year still being typed.
    if (doc.activeElement !== minYear) minYear.value = getPref("graphView.minYear") || "";
    if (doc.activeElement !== maxYear) maxYear.value = getPref("graphView.maxYear") || "";
    isolated.checked = Boolean(getPref("graphView.hideIsolated")); depth.disabled = scope.value === "all";
    expand.disabled = depth.disabled || depth.value === "2";
    if (view.genealogyPanel) view.genealogyPanel.hidden = view.mode !== "genealogy";
  };
  const change = () => run(async () => {
    if (!minYear.checkValidity() || !maxYear.checkValidity()) throw new Error(getString("ui-enter-valid-years"));
    spFilterGraph({ nodes: {} }, [], { minYear: minYear.value, maxYear: maxYear.value });
    for (const [key, value] of [["scope", scope.value], ["depth", depth.value], ["minYear", minYear.value], ["maxYear", maxYear.value], ["hideIsolated", isolated.checked]]) setPref(`graphView.${key}`, value);
    sync(); await view.refreshGraphView();
  });
  for (const input of [scope, depth, minYear, maxYear, isolated]) input.addEventListener("change", change);
  expand.addEventListener("click", () => { depth.value = "2"; change(); });
  refresh.addEventListener("click", () => run(() => view.refreshGraphView()));
  view.status = create("p", container); view.status.className = "sp-graph-status"; view.status.setAttribute("role", "status");
  view.tooltip = create("div", container); view.tooltip.className = "sp-graph-tooltip"; view.tooltip.hidden = true;
  view.syncControls = sync;
  view.refreshCitationPanels = () => manualCitations?.refresh() ?? citationAnalysis?.refresh();
  modes.addEventListener("keydown", event => {
    const buttons = [...modeButtons.values()].filter(button => !button.hidden);
    const index = buttons.indexOf(doc.activeElement);
    if (index < 0 || !["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    const next = event.key === "Home" ? 0 : event.key === "End" ? buttons.length - 1
      : (index + (event.key === "ArrowRight" ? 1 : -1) + buttons.length) % buttons.length;
    buttons[next].focus(); buttons[next].click();
  });
  if (view.modeFunction.genealogy) spBuildGenealogyControls(view, container);
  sync();
}

export function spMakeGraphResizable(view, container, handle, minimum) {
  let drag;
  const height = () => Math.round(container.getBoundingClientRect().height || parseFloat(container.style.height) || minimum);
  const describeHeight = value => {
    const available = Math.max(minimum, container.parentElement.clientHeight);
    handle.setAttribute("aria-valuemin", Math.round(minimum / available * 100));
    handle.setAttribute("aria-valuenow", Math.round(Math.min(1, value / available) * 100));
    handle.setAttribute("aria-valuetext", getString("ui-graph-height-pixels", { args: { value } }));
  };
  const resize = value => {
    const next = Math.max(minimum, value);
    container.style.height = `${next}px`;
    describeHeight(next);
  };
  const save = () => setPref("graphView.height", container.style.height);
  const down = event => {
    if (event.button !== 0) return;
    drag = { id: event.pointerId, y: event.clientY, height: height() };
    handle.setPointerCapture(event.pointerId);
    event.preventDefault();
  };
  const move = event => {
    if (drag?.id === event.pointerId) resize(drag.height - event.clientY + drag.y);
  };
  const up = () => {
    if (!drag) return;
    const { id } = drag; drag = undefined;
    if (handle.hasPointerCapture(id)) handle.releasePointerCapture(id);
    save();
  };
  const key = event => {
    if (!["ArrowUp", "ArrowDown"].includes(event.key)) return;
    event.preventDefault(); resize(height() + (event.key === "ArrowUp" ? 20 : -20)); save();
  };
  handle.tabIndex = 0;
  for (const [name, value] of Object.entries({ role: "separator", "aria-orientation": "horizontal",
    "aria-label": getString("ui-graph-height"), "aria-valuemax": 100 })) handle.setAttribute(name, value);
  describeHeight(height());
  const events = { pointerdown: down, pointermove: move, pointerup: up, pointercancel: up, lostpointercapture: up, keydown: key, focus: () => describeHeight(height()) };
  for (const [event, handler] of Object.entries(events)) handle.addEventListener(event, handler);
  view.cleanups.push(() => {
    for (const [event, handler] of Object.entries(events)) handle.removeEventListener(event, handler);
    if (drag && handle.hasPointerCapture(drag.id)) handle.releasePointerCapture(drag.id);
    drag = undefined;
  });
}
