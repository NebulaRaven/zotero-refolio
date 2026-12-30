import { SPCitationClient,spCitationGraph,spNormalizeDOI } from "../core/graph.ts";
import type { GraphData, GraphEdge } from "../core/models.ts";
import { getString, getErrorMessage } from "../upstream/utils/locale.ts";
import { getPref,setPref } from "../upstream/utils/prefs.ts";
import { LocalStorage } from "../upstream/platform/persistence/storage.ts";
import { config } from "../upstream/config.ts";
import { getFirstSelectedLibraryID } from "../upstream/utils/zoteroSelection.ts";
// SPDX-License-Identifier: AGPL-3.0-or-later
interface CitationRequest {
  libraryID?: number;
  itemIDs?: number[];
  scope?: "selected" | "view" | "library" | "resume";
  reason?: "added" | "empty";
  isCurrent?: () => boolean;
  onAddedDOI?: (id: number, doi: string) => void;
}
interface CitationCheckpoint {
  items: [string, string][];
  completed: string[];
  earlier?: CitationCheckpoint;
}
type CitationWrite = Parameters<LocalStorage["setAndFlush"]>[0][number];
export interface CitationSource {
  source: number;
  target: number;
  manual: boolean;
  crossref: boolean;
  ignored: boolean;
}
let storage: LocalStorage;
let referencesLoading: Promise<Map<string, string[]>>;
let client: SPCitationClient;
let running: { library: string; controller: AbortController } | undefined;
type UpdateListener = (active: boolean, library?: string) => void;
const updateListeners = new Set<UpdateListener>();
const queues: Record<"query" | "write", Promise<unknown>> = { query: Promise.resolve(), write: Promise.resolve() };
export const spCitationUpdatedItems = new Set<number>();

async function citationStorage() {
  storage ??= new LocalStorage(`${config.addonRef}-citations`);
  await storage.lock.promise;
  return storage;
}

export async function spGetCitationReferences(): Promise<Map<string, string[]>> {
  if (addon.api.citationReferences) return addon.api.citationReferences;
  referencesLoading ??= (async () => {
    const data = await citationStorage();
    const references = new Map<string, string[]>();
    for (const [doi, record] of Object.entries(data.cache.references || {}) as Array<[string, { references?: string[] }]>) {
      if (spNormalizeDOI(doi) && Array.isArray(record?.references)) references.set(doi, record.references);
    }
    return addon.api.citationReferences = references;
  })();
  return referencesLoading;
}

export async function spCitationLibraryItems(libraryID: number) {
  return (await Zotero.Items.getAll(libraryID, true, false)).filter(item => item.isRegularItem() && !item.deleted);
}

/** The keys whose stored records belong to an item: its own and those of the duplicates merged into it. */
function recordKeys(item: Zotero.Item) {
  return [item.key, ...item.getRelationsByPredicate(Zotero.Relations.replacedItemPredicate).flatMap(uri => {
    const merged = Zotero.URI.getURIItemLibraryKey(uri);
    return merged && merged.key && merged.libraryID === item.libraryID ? [merged.key] : [];
  })];
}

/** The stored targets of each item, under the keys the items have now. */
function citationRecords(items: Zotero.Item[], data: LocalStorage) {
  const keys = items.filter(({ libraryID }) => data.cache[`manual:${libraryID}`] || data.cache[`ignored:${libraryID}`])
    .map(item => [item, recordKeys(item)] as const);
  const current = new Map(keys.flatMap(([item, stored]) => stored.map(key => [`${item.libraryID}/${key}`, item.key])));
  const read = (kind: "manual" | "ignored") => {
    const records = new Map<string, string[]>();
    for (const [item, stored] of keys) {
      const targets = new Set<string>();
      for (const key of stored) {
        const recorded = data.cache[`${kind}:${item.libraryID}`]?.[key];
        if (Array.isArray(recorded)) for (const target of recorded) targets.add(current.get(`${item.libraryID}/${target}`) ?? target);
      }
      // Two papers citing each other may have been merged into one.
      targets.delete(item.key);
      if (targets.size) records.set(`${item.libraryID}/${item.key}`, [...targets]);
    }
    return records;
  };
  return { manual: read("manual"), ignored: read("ignored") };
}

export async function spGetCitationGraph(items: Zotero.Item[], references?: Map<string, string[]>) {
  references ??= await spGetCitationReferences();
  const { manual, ignored } = citationRecords(items, await citationStorage());
  return spCitationGraph(items, references, manual, ignored);
}

export async function spGetCitationSources(items: Zotero.Item[]) {
  const data = await citationStorage();
  const references = await spGetCitationReferences();
  const records = new Map<string, CitationSource>();
  const mark = (source: number, target: number, kind: "manual" | "ignored" | "crossref") => {
    const key = `${source}/${target}`;
    const row = records.get(key) ?? { source, target, manual: false, crossref: false, ignored: false };
    row[kind] = true;
    records.set(key, row);
  };
  for (const edge of spCitationGraph(items, references).citationEdges) mark(Number(edge.source), Number(edge.target), "crossref");
  // Keep exclusions manageable even if Crossref later stops returning that match.
  const byKey = new Map(items.map(item => [`${item.libraryID}/${item.key}`, item.id]));
  const stored = citationRecords(items, data);
  for (const kind of ["manual", "ignored"] as const) {
    for (const [key, targets] of stored[kind]) {
      const library = key.split("/")[0];
      for (const target of targets) {
        const id = byKey.get(`${library}/${target}`);
        if (id !== undefined) mark(byKey.get(key)!, id, kind);
      }
    }
  }
  return [...records.values()];
}

export function spConfirmCitationUpdate(reason: "added" | "empty", count: number, library: string) {
  const key = reason === "added" ? "citations.onAdd" : "citations.onEmpty";
  const policy = getPref(key);
  if (policy === "update" || policy === "skip") return policy === "update";
  const remember = { value: false };
  const prompt = Services.prompt;
  const result = prompt.confirmEx(Zotero.getMainWindow() as unknown as mozIDOMWindowProxy, "Refolio",
    getString(`ui-citations-${reason}-confirm`, { args: { count, library } }),
    prompt.BUTTON_POS_0! * prompt.BUTTON_TITLE_IS_STRING! + prompt.BUTTON_POS_1! * prompt.BUTTON_TITLE_IS_STRING!,
    getString("ui-update-relations"), getString("ui-skip"), null, getString("ui-remember-choice"), remember);
  if (remember.value) setPref(key, result === 0 ? "update" : "skip");
  return result === 0;
}

function enqueue<T>(operation: () => Promise<T>, kind: "query" | "write" = "write"): Promise<T> {
  const pending = queues[kind].then(operation);
  queues[kind] = pending.catch(() => {});
  return pending;
}

export async function spSaveCitationRelations(items: Zotero.Item[], graph: GraphData) {
  const result = await writeCitationPairs(items, () => graph.citationEdges ?? []);
  return result!.added;
}

async function writeCitationPairs(items: Zotero.Item[], prepare: (byID: ReadonlyMap<number, Zotero.Item>) => GraphEdge[] | undefined) {
  const byID = new Map(items.map(item => [item.id, item]));
  let edges: GraphEdge[] | undefined;
  const changed = new Set<Zotero.Item>();
  const pairs = new Set<string>();
  const added: Array<[Zotero.Item, Zotero.Item]> = [];
  const link = (source: Zotero.Item, target: Zotero.Item) => {
    if (source.relatedItems.includes(target.key)) return;
    source.addRelatedItem(target);
    changed.add(source);
    added.push([source, target]);
    pairs.add([source.id, target.id].sort((a, b) => a - b).join(":"));
  };
  try {
    await Zotero.DB.executeTransaction(async () => {
      // A busy database can hold the transaction in the queue while the user pauses or edits a DOI.
      edges = prepare(byID);
      if (!edges) return;
      for (const edge of edges) {
        const source = byID.get(Number(edge.source)), target = byID.get(Number(edge.target));
        if (!source || !target || source === target || source.libraryID !== target.libraryID) continue;
        if (source.deleted || target.deleted || !source.isEditable() || !target.isEditable()) continue;
        link(source, target);
        link(target, source);
      }
      for (const item of changed) await item.save({ skipDateModifiedUpdate: true });
    });
  } catch (error) {
    // Items not yet saved can still carry pending changes after Zotero rolls back the transaction.
    for (const [source, target] of added) {
      if (source.relatedItems.includes(target.key)) await source.removeRelatedItem(target);
    }
    throw error;
  }
  return edges && { edges, added: pairs.size };
}

export function spObserveCitationUpdate(listener: UpdateListener) {
  updateListeners.add(listener);
  listener(Boolean(running), running?.library);
  return () => { updateListeners.delete(listener); };
}

/** The given libraries with an unfinished update to resume. */
export async function spUnfinishedCitationLibraries(libraryIDs: number[]) {
  const { cache } = await citationStorage();
  return libraryIDs.filter(id => cache.updates?.[String(id)]);
}

export function spCancelCitationUpdate() {
  running?.controller.abort();
}

async function requestReferences(url: string) {
  const signal = running!.controller.signal;
  let cancel: (() => void) | undefined;
  try {
    const response = await Zotero.HTTP.request("GET", url, {
      responseType: "json", timeout: 20000, errorDelayMax: 0,
      cancellerReceiver(fn: () => void) {
        cancel = fn;
        if (signal.aborted) fn();
        else signal.addEventListener("abort", fn, { once: true });
      }
    });
    return response.response;
  } finally {
    if (cancel) signal.removeEventListener("abort", cancel);
  }
}

const scopeLabels = {
  selected: "ui-selected-items", view: "ui-current-view", library: "ui-citations-whole-library", resume: "ui-citations-resume"
};
function confirmScope(scope: keyof typeof scopeLabels, library: string, total: number, pending: number, replace: boolean) {
  const message = getString("ui-citations-scope-confirm", { args: { scope: getString(scopeLabels[scope]), library, total, pending } });
  return Services.prompt.confirm(Zotero.getMainWindow() as unknown as mozIDOMWindowProxy, "Refolio",
    replace ? message + "\n" + getString("ui-citations-replace-job") : message);
}

// A new lookup supersedes the same item in a suspended scope. If another copy shares
// a DOI being retried, its old completion marker cannot vouch for an expired list.
function waitingScopes(scope: CitationCheckpoint | undefined, requested: Map<string, string>, pending: Set<string>): CitationCheckpoint | undefined {
  if (!scope) return;
  const earlier = waitingScopes(scope.earlier, requested, pending);
  const items = scope.items.filter(([key]) => !requested.has(key));
  if (!items.length) return earlier;
  return { items, completed: scope.completed.filter(doi => !pending.has(doi)), earlier };
}

/** Resolves to "paused" when the user or a shutdown stopped the lookup, and to false when there was nothing to do or no consent. */
export function spFetchCitationRelations(options: CitationRequest = {}) {
  const libraryID = options.libraryID ?? getFirstSelectedLibraryID();
  return enqueue(async () => {
    if (!addon.data.alive || options.isCurrent?.() === false) return false;
    if (options.reason && getPref(options.reason === "added" ? "citations.onAdd" : "citations.onEmpty") === "skip") return false;
    const library = Zotero.Libraries.get(libraryID);
    if (!library || !library.editable) throw new Error("ui-error-citations-read-only");
    const data = await citationStorage();
    if (data.loadError) throw data.loadError;
    const jobKey = String(libraryID);
    let previous: CitationCheckpoint | undefined = data.cache.updates?.[jobKey];
    const resume = options.scope === "resume";
    if (resume && !previous) throw new Error("ui-error-citations-no-resume");
    const all = await spCitationLibraryItems(libraryID);
    if (!addon.data.alive || options.isCurrent?.() === false) return false;
    const restricted = options.itemIDs !== undefined || options.scope === "selected" || options.scope === "view";
    const selected = restricted ? new Set(options.itemIDs) : undefined;
    // Snapshot both identities: item IDs can change on restart, and an edited DOI requires fresh consent.
    const eligible = new Map<string, string>();
    for (const item of all) {
      if (selected && !selected.has(item.id)) continue;
      if (options.reason === "added" && spCitationUpdatedItems.has(item.id)) continue;
      const doi = spNormalizeDOI(item.getField("DOI"));
      if (options.reason === "added") options.onAddedDOI?.(item.id, doi);
      if (doi) eligible.set(item.key, doi);
    }
    let requested = eligible;
    if (previous && (resume || options.reason === "empty")) {
      // Only a still-resumable scope should suppress an empty graph's normal update policy.
      while (previous) {
        const remaining = previous.items.filter(([key, doi]) => eligible.get(key) === doi);
        if (remaining.length) {
          if (!resume) return false;
          requested = new Map(remaining);
          break;
        }
        previous = previous.earlier;
      }
      if (!previous) {
        await enqueue(() => data.setAndFlush([{ item: { key: "updates" }, key: jobKey, value: undefined }]));
        if (resume) requested = new Map();
      }
    }
    const dois = [...new Set(requested.values())];
    if (!dois.length) {
      if (!options.reason) window.alert(getString("ui-citations-no-doi"));
      return false;
    }
    if (options.reason === "empty" && (await spGetCitationGraph(all)).citationEdges.length) return false;
    if (!addon.data.alive || options.isCurrent?.() === false) return false;
    const saved = new Set(resume ? previous!.completed : []);
    const completed = new Set(dois.filter(doi => {
      const record = data.cache.references?.[doi];
      return SPCitationClient.isFresh(record) || saved.has(doi) && Array.isArray(record?.references);
    }));
    const pending = new Set(dois.filter(doi => !completed.has(doi)));
    if (options.reason === "empty" && !pending.size) return false;
    if (options.reason && !spConfirmCitationUpdate(options.reason, dois.length, library.name)) return false;
    if (options.scope && !confirmScope(options.scope, library.name, dois.length, pending.size, !!previous && !resume)) return false;
    const references = await spGetCitationReferences();
    if (!addon.data.alive || options.isCurrent?.() === false) return false;
    client ??= new SPCitationClient(requestReferences, milliseconds => Zotero.Promise.delay(milliseconds));
    const failures: Array<{ doi: string; message: string }> = [];
    const batch = new Map<string, { at: number; references: string[] }>();
    const waiting = resume ? previous?.earlier : options.reason ? previous : undefined;
    const earlier = waitingScopes(waiting, requested, pending);
    const progress = new ztoolkit.ProgressWindow(getString("ui-fetch-citations"), { closeTime: -1 });
    running = { library: library.name, controller: new AbortController() };
    const { signal } = running.controller;
    let checkpointSaved = false;
    const persist = (finished: boolean) => enqueue(async () => {
      const writes: CitationWrite[] = [...batch].map(([key, value]) => ({ item: { key: "references" }, key, value }));
      // Pausing defers all native writes. Once those writes succeed, only failed DOIs need a retry.
      const items = finished ? [...requested].filter(([, doi]) => !completed.has(doi)) : [...requested];
      let checkpoint = earlier;
      if (items.length) {
        const current = { items, completed: finished ? [] : [...completed] };
        if (finished && resume && earlier) checkpoint = { ...earlier, earlier: current };
        else if (earlier?.earlier) {
          // Coalesce repeated additions, keeping the other suspended scope available.
          checkpoint = {
            items: [...earlier.items, ...current.items],
            completed: [...new Set([...earlier.completed, ...current.completed])],
            earlier: earlier.earlier
          };
        } else checkpoint = { ...current, earlier };
      }
      writes.push({ item: { key: "updates" }, key: jobKey, value: checkpoint });
      await data.setAndFlush(writes);
      checkpointSaved = true;
      for (const [doi, record] of batch) references.set(doi, record.references);
      batch.clear();
    });
    const pause = async () => {
      if (batch.size || (!checkpointSaved && (addon.data.alive || completed.size))) await persist(false);
      if (addon.data.alive) {
        await addon.api.refreshGraphView?.();
        new ztoolkit.ProgressWindow(getString("ui-mode-citations"), { closeTime: 8000 })
          .createLine({ text: getString("ui-citations-paused", { args: { count: completed.size } }) }).show();
      }
      return "paused" as const;
    };
    try {
      for (const listener of updateListeners) listener(true, library.name);
      progress.createLine({ text: `Crossref · ${library.name}`, type: "default", progress: 0 }).show();
      if (options.scope && !resume && pending.size) await persist(false);
      for (const doi of pending) {
        if (signal.aborted || !addon.data.alive) break;
        try {
          await client.get(doi, signal);
          batch.set(doi, client.cache.get(doi)!);
          completed.add(doi);
        } catch (error) {
          if (signal.aborted || !addon.data.alive) break;
          failures.push({ doi, message: getErrorMessage(error) });
        }
        const done = completed.size + failures.length;
        progress.changeLine({ text: `Crossref · ${library.name} · ${done}/${dois.length}`, progress: done / dois.length * 100 });
        if (batch.size >= 25) await persist(false);
      }
      if (signal.aborted || !addon.data.alive) return await pause();
      if (batch.size) await persist(false);
      const result = await enqueue(async () => {
        const current = await spCitationLibraryItems(libraryID);
        // Offline views retain older lists. Only a fresh list or one completed within
        // this resumable update may create a native pair, even when matching an incoming edge.
        const writable = new Map<string, string[]>(), now = Date.now();
        for (const [doi, refs] of references) {
          if (completed.has(doi) || (!pending.has(doi) && SPCitationClient.isFresh(data.cache.references?.[doi], now))) {
            writable.set(doi, refs);
          }
        }
        const observed = new Map(current.map(item => [item.id, spNormalizeDOI(item.getField("DOI"))]));
        const graph = await spGetCitationGraph(current, writable);
        if (signal.aborted || !addon.data.alive) return;
        const inScope = current.filter(item => requested.get(item.key) === observed.get(item.id));
        const ids = new Set(inScope.map(item => item.id));
        // Match in both directions against the whole library, but never restore an unrelated old pair.
        const edges = graph.citationEdges.filter(edge => ids.has(Number(edge.source)) || ids.has(Number(edge.target)));
        const unchanged = (item: Zotero.Item) => !item.deleted && observed.get(item.id) === spNormalizeDOI(item.getField("DOI"));
        const saved = edges.length ? await writeCitationPairs(current, byID => {
          if (signal.aborted || !addon.data.alive) return;
          // Recheck only the endpoints we may write, once each while holding the transaction.
          const checked = new Map<number, boolean>();
          const valid = (id: number) => {
            if (!checked.has(id)) checked.set(id, unchanged(byID.get(id)!));
            return checked.get(id);
          };
          return edges.filter(edge => valid(Number(edge.source)) && valid(Number(edge.target)));
        }) : { edges, added: 0 };
        if (!saved) return;
        for (const item of inScope) if (unchanged(item) && completed.has(requested.get(item.key)!)) spCitationUpdatedItems.add(item.id);
        return saved;
      });
      if (!result) return await pause();
      if (data.cache.updates?.[jobKey] || failures.length) await persist(true);
      const { edges, added } = result;
      addon.api.citationReport = { requested: dois.length, available: completed.size, failures, edges };
      if (!addon.data.alive) return false;
      await addon.api.refreshGraphView?.();
      new ztoolkit.ProgressWindow(getString("ui-mode-citations"), { closeTime: 8000 }).createLine({
        text: getString("ui-citations-summary", { args: { available: completed.size, total: dois.length, links: edges.length, added, failed: failures.length } }),
        type: failures.length ? "default" : "success"
      }).show();
      return true;
    } finally {
      running = undefined;
      for (const listener of updateListeners) listener(false);
      progress.close();
    }
  }, "query");
}

export function spAddManualCitation(sourceID: number, targetID: number) {
  return spEditCitation(sourceID, targetID, "add");
}

export type CitationOperation = "add" | "remove" | "reverse" | "ignore" | "restore";

export function spEditCitation(sourceID: number, targetID: number, action: CitationOperation) {
  return enqueue(async () => {
    if (!addon.data.alive) return false;
    const source = await Zotero.Items.getAsync(sourceID), target = await Zotero.Items.getAsync(targetID);
    if (!source || !target || source.deleted || target.deleted || !source.isRegularItem() || !target.isRegularItem()
      || source.id === target.id || source.libraryID !== target.libraryID) throw new Error("ui-error-citation-select-two");
    if (!source.isEditable() || !target.isEditable()) throw new Error("ui-error-citations-read-only");
    const data = await citationStorage();
    if (!addon.data.alive) return false;
    if (data.loadError) throw data.loadError;
    const writes: CitationWrite[] = [];
    // A record made before a merge still names the merged duplicate, on either side.
    const recorded = (kind: "manual" | "ignored", from: Zotero.Item, to: Zotero.Item) => {
      const targets = recordKeys(to);
      return recordKeys(from).filter(key => data.cache[`${kind}:${from.libraryID}`]?.[key]?.some((target: string) => targets.includes(target)));
    };
    const update = (kind: "manual" | "ignored", from: Zotero.Item, to: Zotero.Item, include: boolean) => {
      const key = `${kind}:${from.libraryID}`;
      const existing = recorded(kind, from, to);
      if (include) {
        if (!existing.length) writes.push({ item: { key }, key: from.key, value: [...data.cache[key]?.[from.key] ?? [], to.key] });
        return;
      }
      const targets = recordKeys(to);
      for (const source of existing) {
        writes.push({ item: { key }, key: source, value: data.cache[key][source].filter((target: string) => !targets.includes(target)) });
      }
    };
    // Zotero's native pair is undirected and may predate Refolio. Never remove it when editing a direction.
    if (action === "reverse") {
      if (!recorded("manual", source, target).length) throw new Error("ui-error-citations-manual-missing");
      update("manual", target, source, true);
    }
    if (action === "ignore" || action === "restore") update("ignored", source, target, action === "ignore");
    else update("manual", source, target, action === "add");
    const original = writes.map(({ item, key }) => ({ item, key, value: data.cache[item.key]?.[key] }));
    await data.setAndFlush(writes);
    if (action === "add" || action === "reverse") {
      try {
        if (source.deleted || target.deleted) throw new Error("ui-error-citation-select-two");
        if (!source.isEditable() || !target.isEditable()) throw new Error("ui-error-citations-read-only");
        await spSaveCitationRelations([source, target], { nodes: {}, citationEdges: [{ source: source.id, target: target.id }] });
      } catch (error) {
        await data.setAndFlush(original);
        throw error;
      }
    }
    if (addon.data.alive) await addon.api.refreshGraphView?.();
    return addon.data.alive;
  });
}

export async function spShutdownCitations() {
  spCancelCitationUpdate();
  await queues.query;
  await queues.write;
  await storage?.dispose();
  spCitationUpdatedItems.clear();
}
