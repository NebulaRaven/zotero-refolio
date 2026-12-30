import { spAddManualCitation, spCitationLibraryItems, spEditCitation, spGetCitationSources } from "./citations.ts";
import type { CitationOperation, CitationSource } from "./citations.ts";
import { getString, getErrorMessage } from "../upstream/utils/locale.ts";
import { spElement, spSelect, spSelectOptions } from "./ui.ts";
import type { SpElementFactory } from "./ui.ts";
// SPDX-License-Identifier: AGPL-3.0-or-later
const maxResults = 25;

function paperLookup(items: Zotero.Item[]) {
  const byID = new Map(items.map(item => [item.id, item]));
  const labels = new Map<number, string>();
  const terms = new Map<number, string>();
  const severalLibraries = new Set(items.map(item => item.libraryID)).size > 1;
  function describe(id: number) {
    if (!labels.has(id)) {
      const item = byID.get(id)!;
      const title = item.getDisplayTitle() || item.key;
      const authors = item.getCreators().map(person => [person.firstName, person.lastName].filter(Boolean).join(" "));
      const doi = item.getField("DOI");
      const library = severalLibraries && (Zotero.Libraries.get(item.libraryID) as Zotero.Library).name;
      labels.set(id, [title, authors[0], item.getField("year"), doi, library].filter(Boolean).join(" · "));
      terms.set(id, [title, ...authors, doi].join(" ").toLowerCase());
    }
    return labels.get(id)!;
  }
  return {
    describe,
    matches(id: number, words: string[]) {
      if (!words.length) return true;
      describe(id);
      return words.every(word => terms.get(id)!.includes(word));
    },
    choices(words: string[], selected?: number) {
      const ids = new Set<number>();
      if (selected && byID.has(selected)) ids.add(selected);
      for (const item of items) {
        if (ids.size >= maxResults) break;
        if (this.matches(item.id, words)) ids.add(item.id);
      }
      return [...ids].map(id => [String(id), describe(id)] as const);
    }
  };
}

async function libraryPapers(libraryIDs: number[]) {
  return (await Promise.all(libraryIDs.map(spCitationLibraryItems))).flat();
}

function searchWords(query: string) {
  return query.toLowerCase().trim().split(/\s+/).filter(Boolean);
}

function button(create: SpElementFactory, parent: HTMLElement, key: string, click: () => void) {
  const control = create("button", parent, getString(key));
  control.type = "button";
  control.addEventListener("click", click);
  return control;
}

export function spBuildManualCitationControls(view, container: HTMLElement) {
  const create = spElement.bind(null, container.ownerDocument);
  const panel = create("div", container); panel.className = "sp-manual-citation"; panel.hidden = true;
  const manager = create("div", container); manager.className = "sp-citation-manager"; manager.hidden = true;
  let generation = 0, libraryIDs: number[] = [];
  let refreshManager: (() => Promise<void>) | undefined;
  const close = () => {
    generation++;
    refreshManager = undefined;
    for (const element of [panel, manager]) { element.hidden = true; element.replaceChildren(); }
  };
  const current = (own: number) => view.active && own === generation && view.mode === "citations" && libraryIDs.join() === view.libraryIDs.join();
  view.cleanups.push(close);
  return {
    close,
    refresh: () => refreshManager?.(),
    sync() { if (!current(generation)) close(); },
    async open() {
      close(); const own = generation;
      libraryIDs = view.libraryIDs;
      const items = await libraryPapers(libraryIDs);
      if (!current(own)) return;
      const papers = paperLookup(items);
      const selected = view.itemsView.getSelectedItems().filter(item => item.isRegularItem?.() && !item.deleted);
      create("strong", panel, getString("ui-add-citation"));
      const form = create("div", panel); form.className = "sp-citation-fields";
      const field = (label: string, initial?: number) => {
        const row = create("label", form, label);
        const input = create("input", row); input.type = "search";
        input.placeholder = getString("ui-citations-find-paper", { args: { limit: maxResults } });
        input.setAttribute("aria-label", label + " · " + input.placeholder);
        const select = spSelect(container.ownerDocument, row);
        select.setAttribute("aria-label", label);
        const render = (id?: number) => {
          const choices = papers.choices(searchWords(input.value), id);
          const value = id ? String(id) : choices.length === 1 && input.value.trim() ? choices[0][0] : "";
          spSelectOptions(select, [["", getString("ui-select-paper")], ...choices], value);
        };
        input.addEventListener("input", () => render());
        render(initial);
        return { input, id: () => Number(select.value), set(id: number) { input.value = ""; render(id); } };
      };
      const source = field(getString("ui-citing-paper"), selected[0]?.id);
      const target = field(getString("ui-cited-paper"), selected[1]?.id);
      const actions = create("div", panel); actions.className = "sp-actions";
      button(create, actions, "ui-swap-direction", () => {
        const id = source.id(); source.set(target.id()); target.set(id);
      });
      const save = button(create, actions, "ui-save", async () => {
        if (save.disabled || !current(own)) return;
        save.disabled = true;
        try {
          if (!source.id() || !target.id() || source.id() === target.id()) throw new Error("ui-error-citation-select-two");
          if (await spAddManualCitation(source.id(), target.id()) && current(own)) {
            close();
            view.status.textContent = getString("ui-citation-saved");
          }
        } catch (error) { status.textContent = getErrorMessage(error); }
        finally { save.disabled = false; }
      });
      button(create, actions, "ui-cancel", close);
      const status = create("p", panel); status.setAttribute("role", "status");
      panel.hidden = false; source.input.focus();
    },
    async manage() {
      close(); const own = generation;
      libraryIDs = view.libraryIDs;
      let records: CitationSource[] = [];
      let papers = paperLookup([]);
      let revision = 0;
      const toolbar = create("div", manager); toolbar.className = "sp-actions";
      const input = create("input", toolbar); input.type = "search"; input.placeholder = getString("ui-citations-search");
      input.setAttribute("aria-label", input.placeholder);
      const ignored = create("input", create("label", toolbar, getString("ui-citations-ignored"))); ignored.type = "checkbox";
      let offset = 0, editing = false;
      const previous = button(create, toolbar, "ui-citations-previous", () => { offset -= maxResults; render(); });
      const next = button(create, toolbar, "ui-citations-next", () => { offset += maxResults; render(); });
      button(create, toolbar, "ui-citations-close", close);
      create("p", manager, getString("ui-citations-manage-help")).className = "sp-help";
      const status = create("p", manager); status.setAttribute("role", "status");
      const list = create("div", manager);
      const edit = async (record: CitationSource, action: CitationOperation) => {
        if (editing || !current(own)) return;
        editing = true;
        const before = revision;
        try {
          if (!await spEditCitation(record.source, record.target, action) || !current(own)) return;
          // The graph usually refreshes every open manager as part of the edit.
          if (before === revision) await reload();
        } catch (error) { status.textContent = getErrorMessage(error); }
        finally { editing = false; }
      };
      const render = () => {
        const words = searchWords(input.value);
        const matches = records.filter(r => (!ignored.checked || r.ignored) &&
          (papers.matches(r.source, words) || papers.matches(r.target, words)));
        offset = Math.max(0, Math.min(offset, Math.floor((matches.length - 1) / maxResults) * maxResults));
        previous.disabled = offset === 0;
        next.disabled = offset + maxResults >= matches.length;
        const page = matches.slice(offset, offset + maxResults);
        status.textContent = getString("ui-citations-count", { args: { start: page.length ? offset + 1 : 0, end: offset + page.length, count: matches.length } });
        list.replaceChildren();
        for (const record of page) {
          const row = create("div", list);
          create("div", row, papers.describe(record.source) + " → " + papers.describe(record.target));
          const actions = create("div", row); actions.className = "sp-actions";
          const sources = [record.manual && getString("ui-manual"), record.ignored ? getString("ui-citations-ignored") : record.crossref && "Crossref"];
          create("strong", actions, sources.filter(Boolean).join(" · "));
          if (record.manual) {
            button(create, actions, "ui-citations-remove-manual", () => edit(record, "remove"));
            button(create, actions, "ui-citations-reverse-manual", () => edit(record, "reverse"));
          }
          if (record.ignored) button(create, actions, "ui-citations-restore", () => edit(record, "restore"));
          else if (record.crossref) button(create, actions, "ui-citations-ignore", () => edit(record, "ignore"));
        }
      };
      const filter = () => { offset = 0; render(); };
      input.addEventListener("input", filter);
      ignored.addEventListener("change", filter);
      const reload = async () => {
        const request = ++revision;
        const latest = () => current(own) && request === revision;
        try {
          const items = await libraryPapers(libraryIDs);
          if (!latest()) return;
          const sources = await spGetCitationSources(items);
          if (!latest()) return;
          papers = paperLookup(items);
          records = sources;
          render();
        } catch (error) {
          if (!latest()) return;
          records = [];
          render();
          status.textContent = getErrorMessage(error);
        }
      };
      refreshManager = reload;
      manager.hidden = false;
      input.focus();
      await reload();
    }
  };
}
