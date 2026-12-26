import { isRecord } from "./models.ts";
import type { GraphItem,GraphData,GraphNode,GraphEdge,GraphFilter,NodeID,Delay,JsonRequest } from "./models.ts";
// SPDX-License-Identifier: AGPL-3.0-or-later
export function spExtraValue(extra: unknown, field: string): string {
  for (const line of String(extra || "").split(/\r?\n/)) {
    const colon = line.indexOf(":");
    if (colon >= 0 && line.slice(0, colon).trim().toLowerCase() === field.toLowerCase()) {
      return line.slice(colon + 1).trim();
    }
  }
  return "";
}

export function spGraphLabel(item: GraphItem, field = "authorYear", extraField = "Graph Label") {
  const read = (key: string) => { try { return String(item.getField(key) || ""); } catch { return ""; } };
  let text = field === "extra" ? spExtraValue(read("extra"), extraField)
    : field === "title" || field === "shortTitle" ? read(field) : "";
  if (!text && field !== "authorYear") text = read("shortTitle") || read("title");
  if (!text) {
    const author = item.getCreators?.()[0];
    const name = author?.lastName || author?.name || "";
    text = name ? [name, read("year")].filter(Boolean).join(", ") : read("title");
  }
  const chars = Array.from(text || item.getDisplayTitle?.() || item.key || "Untitled");
  return chars.length > 80 ? chars.slice(0, 60).join("") + " … " + chars.slice(-16).join("") : chars.join("");
}

export function spNormalizeDOI(value: unknown): string {
  const text = String(value || "").trim().replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, "").replace(/^doi:\s*/i, "");
  return /^10\.\d{4,9}\/\S+$/i.test(text) ? text.toLowerCase() : "";
}

export function spCitationGraph(items: GraphItem[], references: ReadonlyMap<string, string[]>,
  manual: ReadonlyMap<string, string[]> = new Map(), ignored: ReadonlyMap<string, string[]> = new Map()
): GraphData & { citationEdges: GraphEdge[] } {
  const nodes: Record<string, GraphNode> = {};
  const byDOI = new Map<string, GraphItem[]>();
  const byKey = new Map<string, GraphItem>();
  const edges: GraphEdge[] = [];
  for (const item of items) {
    nodes[item.id] = { links: {}, type: "item" };
    const doi = spNormalizeDOI(item.getField("DOI"));
    if (doi) {
      const matches = byDOI.get(doi) || [];
      matches.push(item); byDOI.set(doi, matches);
    }
    if (item.key) byKey.set(`${item.libraryID}/${item.key}`, item);
  }
  for (const item of items) {
    const doi = spNormalizeDOI(item.getField("DOI"));
    const targets = new Set((references.get(doi) || []).map(spNormalizeDOI).filter(Boolean));
    const link = (target: GraphItem | undefined) => {
      if (!target || target.id === item.id || target.libraryID !== item.libraryID || nodes[item.id].links[target.id]) return;
      nodes[item.id].links[target.id] = true;
      edges.push({ source: item.id, target: target.id });
    };
    // Ignore one directed Crossref match, never an independent manual record or another copy of the same DOI.
    const excluded = ignored.get(`${item.libraryID}/${item.key}`);
    for (const target of targets) {
      if (target === doi) continue;
      for (const match of byDOI.get(target) || []) {
        if (!match.key || !excluded?.includes(match.key)) link(match);
      }
    }
    for (const key of manual.get(`${item.libraryID}/${item.key}`) || []) {
      link(byKey.get(`${item.libraryID}/${key}`));
    }
  }
  return { nodes, citationEdges: edges, citationDataAvailable: edges.length > 0 || items.some(item => references.has(spNormalizeDOI(item.getField("DOI")))) };
}

// One hub per shared value keeps links linear; pairwise links grow with the square of the papers sharing it.
// The prefix keeps hub ids apart from numeric item ids; the "tag" type gives hubs the renderer's tag colour
// and makes clicking one select its papers, as for note tags.
export function spSharedGraph<T extends Pick<GraphItem, "id">>(items: T[], valuesFor: (item: T) => string[], prefix: string): GraphData {
  const nodes: Record<string, GraphNode> = Object.fromEntries(items.map(item => [item.id, { links: {}, type: "item" }]));
  const groups = new Map<string, number[]>();
  for (const item of items) for (const value of new Set(valuesFor(item).filter(Boolean))) {
    if (!groups.has(value)) groups.set(value, []);
    groups.get(value)!.push(item.id);
  }
  for (const [value, ids] of groups) if (ids.length > 1) {
    nodes[`${prefix}:${value}`] = { links: Object.fromEntries(ids.map(id => [id, true])), type: "tag", hub: true, label: value };
  }
  return { nodes };
}

// A view replaces its raw graph when the library changes. Only retain the last year
// range per snapshot so browsing different ranges doesn't retain multiple copies.
interface Neighbourhood {
  min: number | null;
  max: number | null;
  adjacent: Map<string, Set<string>>;
  outgoing?: Map<string, number[]>;
}
const neighbourhoods = new WeakMap<GraphData, Neighbourhood>();
function neighbourhood(graph: GraphData, min: number | null, max: number | null): Neighbourhood {
  const cached = neighbourhoods.get(graph);
  if (cached && cached.min === min && cached.max === max) return cached;
  const source = graph.nodes;
  const adjacent = new Map<string, Set<string>>();
  for (const id of Object.keys(source)) {
    const { year, hub, type } = source[id];
    if (hub || type === "tag" || (min === null && max === null) || (typeof year === "number" && Number.isInteger(year)
      && (min === null || year >= min) && (max === null || year <= max))) adjacent.set(id, new Set());
  }
  for (const [id, neighbours] of adjacent) for (const other of Object.keys(source[id].links || {})) {
    if (adjacent.has(other) && id !== other) { neighbours.add(other); adjacent.get(other)!.add(id); }
  }
  const outgoing = graph.citationEdges ? new Map<string, number[]>() : undefined;
  graph.citationEdges?.forEach((edge, i) => {
    const key = String(edge.source);
    if (!outgoing!.has(key)) outgoing!.set(key, []);
    outgoing!.get(key)!.push(i);
  });
  const index = { min, max, adjacent, outgoing };
  neighbourhoods.set(graph, index);
  return index;
}

// Neighbourhood distance ignores edge direction; the displayed edges retain it.
// Hubs stand for a shared value, so crossing one costs no depth level: papers sharing a tag stay one step apart.
export function spFilterGraph(graph: GraphData, seeds: NodeID[], { scope = "selected", depth = 1, minYear = "", maxYear = "", hideIsolated = false }: GraphFilter = {}): GraphData {
  const source = graph.nodes || {};
  const yearBound = (value: string | number | null | undefined) => value === "" || value == null ? null : Number(value);
  const min = yearBound(minYear), max = yearBound(maxYear);
  if ((min !== null && !Number.isInteger(min)) || (max !== null && !Number.isInteger(max)) || (min !== null && max !== null && min > max)) {
    throw new Error("ui-error-invalid-year-range");
  }
  if (scope !== "all" && !seeds.length) return { ...graph, nodes: {}, citationEdges: graph.citationEdges && [] };
  const { adjacent, outgoing } = neighbourhood(graph, min, max);
  const selected = new Set(seeds.map(String).filter(id => adjacent.has(id)));
  const visible = scope === "all" ? new Set(adjacent.keys()) : new Set(selected);
  if (scope !== "all") {
    const levels = Math.max(1, Math.min(2, Number(depth) || 1));
    let frontier = [...selected];
    for (let level = 0; ; level++) {
      // Entering a hub is free, so hubs next to this level join it and their papers are one level further.
      for (let i = 0; i < frontier.length; i++) for (const other of adjacent.get(frontier[i])!) {
        if (source[other].hub && !visible.has(other)) { visible.add(other); frontier.push(other); }
      }
      if (level === levels) break;
      const next: string[] = [];
      for (const id of frontier) for (const other of adjacent.get(id) || []) {
        if (!visible.has(other)) { visible.add(other); next.push(other); }
      }
      frontier = next;
    }
  }
  // Shared hubs need two visible papers. A note tag belongs to each individual note.
  for (const id of visible) if (source[id].type === "tag" || source[id].hub) {
    let needed = source[id].hub ? 2 : 1;
    for (const other of adjacent.get(id)!) {
      if (visible.has(other) && !source[other].hub && --needed === 0) break;
    }
    if (needed) visible.delete(id);
  }
  if (hideIsolated) for (const id of [...visible]) {
    if (![...adjacent.get(id)!].some(other => visible.has(other))) visible.delete(id);
  }
  const nodes = Object.fromEntries([...visible].map(id => [id, {
    ...source[id], links: Object.fromEntries(Object.entries(source[id].links || {}).filter(([other]) => visible.has(other) && other !== id))
  }]));
  const edges = graph.citationEdges;
  const citationEdges = edges && outgoing && visible.size * 4 < adjacent.size
    ? [...visible].flatMap(id => outgoing.get(id) || []).sort((a, b) => a - b)
      .map(i => edges[i]).filter(edge => visible.has(String(edge.target)))
    : edges?.filter(edge => visible.has(String(edge.source)) && visible.has(String(edge.target)));
  return { ...graph, nodes, citationEdges };
}

export class SPCitationClient {
    declare request: JsonRequest;
    declare delay: Delay;
    declare now: () => number;
    declare cache: Map<string, { at: number; references: string[] }>;
    declare inFlight: Map<string, Promise<string[]>>;
    declare queue: Promise<unknown>;
    declare lastStart: number;
  constructor(request: JsonRequest, delay: Delay, now = Date.now) {
    this.request = request; this.delay = delay; this.now = now;
    this.cache = new Map(); this.inFlight = new Map(); this.queue = Promise.resolve(); this.lastStart = -Infinity;
  }
  get(doi: string, signal?: AbortSignal): Promise<string[]> {
    doi = spNormalizeDOI(doi);
    if (!doi) return Promise.reject(new Error("ui-error-invalid-doi"));
    const cached = this.cache.get(doi);
    if (cached && SPCitationClient.isFresh(cached, this.now())) return Promise.resolve(cached.references);
    if (this.inFlight.has(doi)) return this.inFlight.get(doi)!;
    const pending = this.queue.catch(() => {}).then(async () => {
      if (signal?.aborted) throw new Error("ui-error-citation-cancelled");
      await this.delay(Math.max(0, 1000 - (this.now() - this.lastStart)));
      if (signal?.aborted) throw new Error("ui-error-citation-cancelled");
      this.lastStart = this.now();
      const response = await this.request(`https://api.crossref.org/works/${encodeURIComponent(doi)}`);
      if (signal?.aborted) throw new Error("ui-error-citation-cancelled");
      const message = isRecord(response) && isRecord(response.message) ? response.message : undefined;
      if (!isRecord(response) || response.status !== "ok" || !message || !Array.isArray(message.reference)) {
        throw new Error("ui-error-no-crossref-references");
      }
      const references = message.reference.map((ref: unknown) => spNormalizeDOI(isRecord(ref) ? ref.DOI : undefined)).filter(Boolean);
      if (this.cache.size >= 1000) this.cache.delete(this.cache.keys().next().value!);
      this.cache.set(doi, { at: this.now(), references });
      return references;
    });
    this.queue = pending.catch(() => {});
    this.inFlight.set(doi, pending);
    pending.then(() => this.inFlight.delete(doi), () => this.inFlight.delete(doi));
    return pending;
  }
  static isFresh(record: { at: number; references: string[] } | undefined, now = Date.now()): boolean {
    return !!record && Array.isArray(record.references) && now - record.at < 86400000;
  }
}
