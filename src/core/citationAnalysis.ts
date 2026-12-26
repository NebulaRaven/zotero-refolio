// SPDX-License-Identifier: AGPL-3.0-or-later
import { spNormalizeDOI } from "./graph.ts";
import type { GraphItem, GraphEdge } from "./models.ts";

export interface CitationComparison {
  source: number;
  target?: number;
  path: number[];
  common: string[];
  coupled: { id: number; count: number }[];
  labels: Map<string, number>;
  missing: number;
}

// Use resolved links for library items (including manual corrections and exclusions).
// References outside the library still count for bibliographic coupling.
export function compareCitations(items: GraphItem[], edges: GraphEdge[], references: ReadonlyMap<string, string[]>,
  source: number, target?: number): CitationComparison {
  const byID = new Map(items.map(item => [item.id, item]));
  const first = byID.get(source);
  if (!first || (target !== undefined && (!byID.has(target) || target === source))
    || items.some(item => item.libraryID !== first.libraryID)) throw new Error("ui-analysis-selection");
  const local = new Set<string>();
  const keys = new Map<number, string>();
  for (const item of items) {
    const key = spNormalizeDOI(item.getField("DOI")) || "#" + item.id;
    keys.set(item.id, key);
    local.add(key);
  }
  const next = new Map<number, number[]>();
  for (const edge of edges) {
    const from = Number(edge.source), to = Number(edge.target);
    if (!byID.has(from) || !byID.has(to) || from === to) continue;
    if (!next.has(from)) next.set(from, []);
    next.get(from)!.push(to);
  }
  function bibliography(id: number) {
    const result = new Set((next.get(id) || []).map(to => keys.get(to)!));
    for (const raw of references.get(keys.get(id)!) || []) {
      const doi = spNormalizeDOI(raw);
      if (doi && !local.has(doi)) result.add(doi);
    }
    result.delete(keys.get(id)!);
    return result;
  }
  // Link a shared DOI only when both bibliographies point to the same unambiguous library copy.
  const labels = new Map<string, number>();
  if (target !== undefined) {
    const candidates = new Set(next.get(source));
    const ambiguous = new Set<string>();
    for (const id of new Set(next.get(target))) if (candidates.has(id)) {
      const key = keys.get(id)!;
      if (labels.has(key)) ambiguous.add(key);
      labels.set(key, id);
    }
    for (const key of ambiguous) labels.delete(key);
  }
  const seed = bibliography(source);
  const coupled: CitationComparison["coupled"] = [];
  const common: string[] = [];
  let missing = 0;
  for (const { id } of items) {
    if (!references.has(keys.get(id)!)) missing++;
    if (id === source || !seed.size) continue;
    let count = 0;
    for (const ref of bibliography(id)) if (seed.has(ref)) {
      count++;
      if (id === target) common.push(ref);
    }
    if (count) coupled.push({ id, count });
  }
  coupled.sort((a, b) => b.count - a.count || a.id - b.id);
  const path = target === undefined ? [] : shortestPath(next, source, target);
  return { source, target, path, common, labels, coupled, missing };
}

function shortestPath(next: Map<number, number[]>, start: number, end: number) {
  const previous = new Map<number, number>([[start, start]]);
  const queue = [start];
  for (let i = 0; i < queue.length; i++) {
    const from = queue[i];
    for (const id of next.get(from) || []) {
      if (previous.has(id)) continue;
      previous.set(id, from);
      if (id === end) {
        const path = [end];
        for (let p = end; p !== start;) { p = previous.get(p)!; path.push(p); }
        return path.reverse();
      }
      queue.push(id);
    }
  }
  return [];
}
