// SPDX-License-Identifier: AGPL-3.0-or-later
import assert from 'node:assert/strict';
import test from 'node:test';
import { compareCitations } from '../src/core/citationAnalysis.ts';
import { spCitationGraph, spFilterGraph, spSharedGraph } from '../src/core/graph.ts';

const paper = (id: number, doi = '10.1234/' + id, libraryID = 1) =>
  ({ id, libraryID, key: 'K' + id, getField: (field: string) => field === 'DOI' ? doi : '' });

test('citation paths follow the shortest directed route, terminate on cycles and stay in one library', () => {
  const items = [1, 2, 3, 4, 5].map(id => paper(id));
  const edges = [[1, 2], [2, 3], [3, 1], [3, 4], [1, 5], [5, 4]].map(([source, target]) => ({ source, target }));
  const refs = new Map<string, string[]>();
  assert.deepEqual(compareCitations(items, edges, refs, 1, 4).path, [1, 5, 4]);
  assert.deepEqual(compareCitations(items, edges, refs, 4, 1).path, []);
  assert.deepEqual(compareCitations(items, edges.slice(0, 3), refs, 1, 4).path, []);
  assert.throws(() => compareCitations([...items, paper(6, '', 2)], edges, refs, 1, 6), /selection/);
  assert.throws(() => compareCitations(items, edges, refs, 1, 1), /selection/);
});

test('coupling counts each shared DOI once, respects exclusions and includes manual links without DOIs', () => {
  const items = [paper(1), paper(2), paper(3), paper(4, ''), paper(5)];
  const references = new Map([
    ['10.1234/1', ['10.1234/3', '10.1234/out', 'https://doi.org/10.1234/OUT', 'invalid']],
    ['10.1234/2', ['10.1234/3', 'doi:10.1234/Out']],
    ['10.1234/5', ['10.1234/out']]
  ]);
  const manual = new Map([['1/K1', ['K4']], ['1/K2', ['K4']]]);
  const ignored = new Map([['1/K1', ['K3']]]);
  const graph = spCitationGraph(items, references, manual, ignored);
  const result = compareCitations(items, graph.citationEdges, references, 1, 2);
  assert.deepEqual(result.common, ['#4', '10.1234/out']);
  assert.equal(result.labels.get('#4'), 4);
  assert.deepEqual(result.coupled, [{ id: 2, count: 2 }, { id: 5, count: 1 }]);
  assert.equal(result.missing, 2);
  assert.deepEqual(compareCitations(items, graph.citationEdges, references, 1).coupled, result.coupled);
});

test('a common DOI links to the matching copy only when it is unambiguous', () => {
  const items = [paper(1), paper(2), paper(3), paper(4, '10.1234/3')];
  const refs = new Map([['10.1234/1', ['10.1234/3']], ['10.1234/2', ['10.1234/3']]]);
  const shared = (ignored: Map<string, string[]>) => compareCitations(items,
    spCitationGraph(items, refs, new Map(), ignored).citationEdges, refs, 1, 2);
  assert.equal(shared(new Map([['1/K1', ['K3']]])).labels.get('10.1234/3'), 4);
  assert.equal(shared(new Map()).labels.size, 0);
  assert.deepEqual(shared(new Map()).common, ['10.1234/3']);
});

test('changing graph selection reuses the index until the year range or snapshot changes', () => {
  const graph = spSharedGraph([1, 2, 3, 4].map(id => ({ id })), item => [String(item.id % 2)], 'tag');
  let reads = 0;
  Object.defineProperty(graph.nodes[2], 'links', { get() { reads++; return {}; } });
  graph.nodes[1].year = 2023;
  graph.nodes[3].year = 2024;
  assert.deepEqual(Object.keys(spFilterGraph(graph, [1]).nodes), ['1', '3', 'tag:1']);
  const initial = reads;
  assert.ok(initial);
  spFilterGraph(graph, [3]);
  assert.equal(reads, initial);
  assert.deepEqual(Object.keys(spFilterGraph(graph, [3], { minYear: 2024 }).nodes), ['3']);
  spFilterGraph(graph, [1]);
  assert.ok(reads > initial);
  const rebuilt = reads;
  spFilterGraph({ ...graph }, [3]);
  assert.ok(reads > rebuilt);
});

test('the sparse citation index preserves edge direction and input order', () => {
  const items = Array.from({ length: 40 }, (_, i) => paper(i + 1));
  const graph = spCitationGraph(items, new Map(), new Map([['1/K1', ['K2']], ['1/K2', ['K1', 'K3']], ['1/K4', ['K5']]]));
  assert.deepEqual(spFilterGraph(graph, [2]).citationEdges, graph.citationEdges.slice(0, 3));
  assert.deepEqual(spFilterGraph(graph, [4]).citationEdges, graph.citationEdges.slice(3));
});
