import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { script } from './source.mts';
import { spFilterGraph, spSharedGraph } from '../src/core/graph.ts';
import { replaceOwnedProperty } from '../src/upstream/utils/ownedResource.ts';

const graphViewFile = new URL('../src/upstream/features/collections/graphView.ts', import.meta.url);
async function loadGraphView(extra: Record<string, unknown> = {}) {
  const ctx: vm.Context = { spFilterGraph, spSharedGraph, replaceOwnedProperty, ztoolkit: { log() {} }, ...extra };
  vm.runInNewContext(await script(new URL('../src/app/graphControls.ts', import.meta.url), 'spInitialGraphMode'), ctx);
  vm.runInNewContext(await script(graphViewFile), ctx);
  return ctx;
}

/** A graph mounted in an item table, with the parts of Zotero's item tree it uses. */
async function mountedGraph(prefs: Record<string, unknown> = {}) {
  const selected: number[][] = [], keys: string[] = [];
  const event = () => { const listeners = new Set<() => void>(); return { listeners, addListener: listener => { listeners.add(listener); }, removeListener: listener => { listeners.delete(listener); } }; };
  const itemsView = { onSelect: event(), onRefresh: event(), selectItems: ids => { selected.push([...ids]); },
    handled: {} as Record<string, (event: { target: unknown; key: string }) => unknown>,
    // Zotero hands the table its bound handlers on every render.
    forceUpdate() { this.handled = { keydown: this.handleKeyDown.bind(this), keyup: this.handleKeyUp.bind(this) }; },
    handleKeyDown(event) { keys.push(`down ${event.key}`); return this === itemsView; },
    handleKeyUp(event) { keys.push(`up ${event.key}`); return this === itemsView; } };
  itemsView.forceUpdate();
  const ctx = await loadGraphView({ ZoteroPane: { itemsView }, getPref: key => prefs[key],
    window: { ResizeObserver: class { observe() {} disconnect() {} } } });
  const nodes: Array<{ id: string; type: string; getDisplayText?: () => string }> = [
    { id: '1', type: 'item' }, { id: '2', type: 'item' }, { id: 'tag:Theory/a', type: 'tag' }];
  const renderer = { nodes, containerEl: { style: {} }, setData() {}, changed() {}, onResize() {} };
  const view = Object.create(ctx.GraphView.prototype), input = {};
  let refreshes = 0;
  Object.assign(view, { active: true, cleanups: [], mode: 'tag', container: { contains: node => node === input },
    refreshGraphView: async () => {}, queueSelectionRefresh() { refreshes++; } });
  await view.initIFrame({ contentWindow: { renderer }, addEventListener() {}, removeEventListener() {} });
  return { view, itemsView, nodes, renderer, selected, keys, input, get refreshes() { return refreshes; } };
}

test('tag hubs show the tag rather than their id and clicking one selects its papers', async () => {
  const { view, nodes, renderer, selected } = await mountedGraph();
  const papers = [{ id: 1, tags: ['Theory/a'] }, { id: 2, tags: ['Theory/a'] }, { id: 3, tags: ['Method/a'] }];
  view.setData(spFilterGraph(spSharedGraph(papers, p => p.tags, 'tag'), [1]));
  assert.equal(nodes[2].getDisplayText!(), 'Theory/a');
  (renderer as any).onNodeClick({}, 'tag:Theory/a', 'tag');
  assert.deepEqual(selected, [[1, 2]]);
});

test('each opening of the graph shows the default view, or else keeps the view used in this tab', async () => {
  const prefs: Record<string, unknown> = { 'graphView.mode': 'citations', 'graphView.defaultMode': 'last' }; let click!: () => Promise<void>;
  const ctx = await loadGraphView({ config: { addonRef: 'test' }, getString: key => key, getPref: key => prefs[key], setPref: (key, value) => { prefs[key] = value; },
    ztoolkit: { log() {}, UI: { insertElementBefore: ({ listeners }) => { click = listeners[0].listener; return { remove() {} }; } } } });
  const refreshed: unknown[] = [], view = Object.create(ctx.GraphView.prototype);
  Object.assign(view, { active: true, cleanups: [], mode: 'citations', rendererReady: undefined as Promise<void> | undefined, container: { style: { display: 'none' } },
    libraryView: { tabID: 'tab', getElement: () => ({ nextElementSibling: {} }) },
    syncControls() { this.mode ||= ctx.spInitialGraphMode(['citations', 'note', 'tag']); },
    async ensureRenderer() { this.rendererReady ??= Promise.resolve(); }, async refreshGraphView() { refreshed.push(this.mode); }, async promptForCitationRelations() {} });
  view.registerButton();
  const open = async () => { await click(); const { mode } = view; await click(); return mode; };
  // Another library tab switched its view while this graph was still closed.
  prefs['graphView.mode'] = 'tag'; assert.equal(await open(), 'tag');
  prefs['graphView.mode'] = 'note'; assert.equal(await open(), 'tag');
  prefs['graphView.defaultMode'] = 'note'; assert.equal(await open(), 'note');
  view.mode = 'tag'; assert.equal(await open(), 'note');
  assert.deepEqual(refreshed, ['tag', 'note', 'note'], 'The first opening draws the graph on its own');
});

test('keys pressed in the graph stay out of the item table, which keeps its own', async () => {
  const f = await mountedGraph();
  const { keydown, keyup } = f.itemsView.handled;
  // The table skips its own handling when the handler returns false.
  assert.equal(keydown({ target: f.input, key: '2' }), false);
  assert.equal(keyup({ target: f.input, key: 'Tab' }), false);
  assert.deepEqual(f.keys, []);
  assert.equal(keydown({ target: {}, key: '2' }), true);
  assert.equal(keyup({ target: {}, key: 'Tab' }), true);
  assert.deepEqual(f.keys, ['down 2', 'up Tab']);
  for (const cleanup of f.view.cleanups) cleanup();
  f.itemsView.forceUpdate();
  assert.equal(f.itemsView.handled.keydown({ target: f.input, key: '2' }), true);
});

test('a search or tag filter refreshes a graph of the current view even with nothing selected', async () => {
  const prefs: Record<string, unknown> = { 'graphView.scope': 'all' };
  const f = await mountedGraph(prefs);
  const { onRefresh, onSelect } = f.itemsView;
  for (const listener of onRefresh.listeners) listener();
  assert.equal(f.refreshes, 1);
  // The selected scope does not depend on which rows are listed.
  prefs['graphView.scope'] = 'selected';
  for (const listener of onRefresh.listeners) listener();
  assert.equal(f.refreshes, 1);
  for (const cleanup of f.view.cleanups) cleanup();
  assert.equal(onRefresh.listeners.size + onSelect.listeners.size, 0);
});

for (const tableID of ['item-tree-main-default', 'item-tree-main-recentlyRead', 'item-tree-main-default-tab-x1'])
  test(`the graph waits for the item table #${tableID} instead of mounting in the loading message`, async () => {
    const node = (className: string, id = '') => ({ className, id, children: [] as unknown[], append(child: unknown) { this.children.push(child); } });
    const message = node('items-tree-message'), placeholder = node('virtualized-table'), table = node('virtualized-table', tableID);
    let rows = [message, placeholder], mutated: (() => void) | undefined, disconnected = 0;
    const matches = (selector: string) => {
      const [, className, prefix] = selector.match(/^\.([\w-]+)\[id\^="([\w-]+)"\]$/) ?? [];
      return rows.find(row => prefix && row.className === className && row.id.startsWith(prefix)) ?? null;
    };
    const libraryView = { tabID: 'tab-x1', ownerDocument: {}, querySelector: matches,
      getElement: () => ({ get firstElementChild() { return rows[0]; } }) };
    const element = () => ({ style: {}, append() {}, insertBefore() {} });
    const ctx = await loadGraphView({ getPref: () => false, config: { addonRef: 'stylepersonal' },
      ztoolkit: { log() {}, UI: { createElement: (_doc, _tag, options) => ({ ...element(), style: options.styles || {} }) } },
      spElement: element, spBuildGraphControls() {}, spMakeGraphResizable() {} });
    const view = Object.create(ctx.GraphView.prototype);
    Object.assign(view, { libraryView, active: true, cleanups: [], getTheme: () => 'light', setTheme() {},
      owner: { MutationObserver: class { constructor(callback: () => void) { mutated = callback; } observe() {} disconnect() { disconnected++; } } } });
    const mounted = view.createContainer();
    await Promise.resolve();
    assert.equal(message.children.length + placeholder.children.length, 0);
    mutated!(); assert.equal(disconnected, 0);
    rows = [message, table]; mutated!(); await mounted;
    assert.deepEqual(table.children, [view.container]);
    assert.equal(message.children.length, 0); assert.equal(disconnected, 1);
  });

class Paper {
  declare id: number; declare libraryID: number; declare key: string; declare itemType: string;
  declare date: string; declare tags: string[];
  constructor(id: number, date: string, tags: string[]) {
    Object.assign(this, { id, libraryID: 1, key: `KEY${id}`, itemType: 'journalArticle', date, tags });
  }
  isRegularItem() { return true; }
  getField(name: string) { return name === 'date' ? this.date : name === 'title' ? `Title ${this.id}` : ''; }
  getDisplayTitle() { return `Title ${this.id}`; }
  getTags() { return this.tags.map(tag => ({ tag })); }
  getCreators() { return []; }
  getNotes(): number[] { return []; }
}
async function graphFixture(rows: unknown[], prefs: Record<string, unknown> = {}, extra: Paper[] = []) {
  const papers = [...rows, ...extra].filter((row): row is Paper => row instanceof Paper);
  const labelled: number[] = [], built: Paper[][] = [];
  const pane = { selected: [] as Paper[], getSortedItems: () => rows, getSelectedItems: () => pane.selected };
  // ZoteroPane answers for the selected tab. With a reader in front that is its item, not the item list.
  const readerItem = new Paper(99, '2024', ['reader']);
  const ctx = await loadGraphView({ ZoteroPane: { itemsView: pane, getSortedItems: () => [readerItem], getSelectedItems: () => [readerItem] },
    getPref: key => prefs[key], getFirstSelectedCollection: () => undefined, getFirstSelectedLibraryID: () => 1,
    Zotero: { Item: Paper, Libraries: { userLibraryID: 1 }, Groups: { getLibraryIDFromGroupID: id => id === 5001 ? 7 : false }, Items: {
      get: id => papers.find(paper => paper.id === id),
      getAsync: async ids => papers.filter(paper => ids.includes(paper.id)),
      getByLibraryAndKey: (libraryID, key) => papers.find(paper => paper.libraryID === libraryID && paper.key === key)
    } } });
  const view = Object.create(ctx.GraphView.prototype);
  Object.assign(view, { active: true, cleanups: [], mode: 'tag',
    getItemDisplayText: item => { labelled.push(item.id); return `Paper ${item.id}`; } });
  view.modeFunction = { tag: items => { built.push(items); return view.getGraphByTagLink(items); }, note: items => view.getGraphByNoteLink(items) };
  return { ctx, view, pane, labelled, built };
}

test('the graph labels only papers that survive the filter and skips trash rows that are not items', async () => {
  const papers = [new Paper(1, '2020', ['x']), new Paper(2, '2021-05-01', ['x']), new Paper(3, '2019', ['y']),
    new Paper(4, '2022', ['y']), new Paper(5, '', ['y'])];
  // Zotero 10 lists deleted collections and searches in the trash; their ids can equal item ids.
  const deletedCollection = { id: 3, key: 'COLL', name: 'Old collection' };
  const f = await graphFixture([...papers, deletedCollection], { 'graphView.scope': 'all', 'graphView.minYear': '2020' });
  const graph = await f.view.getGraph();
  assert.deepEqual(f.built.map(items => items.map(item => item.id)), [[1, 2, 3, 4, 5]]);
  assert.deepEqual(Object.keys(graph.nodes).sort(), ['1', '2', '4', 'tag:x']);
  assert.deepEqual(f.labelled.sort(), [1, 2, 4]);
  assert.deepEqual([graph.nodes[2].label, graph.nodes[2].fullLabel, graph.nodes[2].year], ['Paper 2', 'Title 2', 2021]);
  assert.equal(graph.nodes['tag:x'].label, 'x');
  f.view.mode = 'note';
  assert.deepEqual({ ...(await f.view.getGraph()).nodes }, {});
});

test('a graph refreshed while a reader is in front still shows its own item list', async () => {
  const papers = [new Paper(1, '2020', ['x']), new Paper(2, '2021', ['x']), new Paper(3, '2022', ['y'])];
  const { view, pane } = await graphFixture(papers, { 'graphView.scope': 'selected' });
  pane.selected = [papers[0]];
  assert.deepEqual(Object.keys((await view.getGraph()).nodes).sort(), ['1', '2', 'tag:x']);
});

class Note extends Paper {
  declare parentItem?: Paper;
  declare links: number[];
  constructor(id: number, tags: string[], parentItem?: Paper, links: number[] = []) {
    super(id, '', tags);
    this.itemType = 'note';
    this.parentItem = parentItem;
    this.links = links;
  }
  isRegularItem() { return false; }
  getNote() { return this.links.map(id => '<a href="zotero://note/u/KEY' + id + '/">Link</a>').join(''); }
}

test('numeric note tags have distinct nodes and never create a directed note link', async () => {
  const first = new Note(2024, []), second = new Note(2, ['2024']);
  for (const items of [[first, second], [second, first]]) {
    const { view } = await graphFixture(items, { 'graphView.scope': 'all' });
    view.mode = 'note';
    const { nodes } = await view.getGraph();
    assert.deepEqual(Object.keys(nodes[2024].links), []);
    assert.equal(nodes['tag:2024'].label, '2024');
    assert.deepEqual(Object.keys(nodes['tag:2024'].links), ['2']);
  }
});

test('note links are resolved in the library they name', async () => {
  const groupNote = (id: number, key: string, html: string) => Object.assign(new Note(id, []), { libraryID: 7, key, getNote: () => html });
  const link = (library: string, key: string) => `<a href="zotero://note/${library}/${key}/?line=2">Link</a>`;
  // KEY2 exists in both libraries, and 7 is the library ID of the group with ID 5001.
  const first = groupNote(11, 'KEY1', link('5001', 'KEY2') + link('u', 'KEY2') + link('5001', 'KEY1') + link('404', 'KEY2'));
  const second = groupNote(12, 'KEY2', link('7', 'KEY1'));
  const mine = new Note(2, []), linking = Object.assign(new Note(3, []), { getNote: () => link('5001', 'KEY1') });
  const { view } = await graphFixture([first, second, mine, linking], { 'graphView.scope': 'all' });
  view.mode = 'note';
  const { nodes } = await view.getGraph();
  assert.deepEqual([11, 12, 2, 3].map(id => Object.keys(nodes[id].links)), [['2', '12'], [], [], ['11']]);
});

test('note tags named after object properties remain selectable by their original labels', async () => {
  const tags = ['constructor', 'toString', '__proto__', 'tag:2'];
  const { view } = await graphFixture([new Note(1, tags, undefined, [2]), new Note(2, [])], { 'graphView.scope': 'all' });
  view.mode = 'note';
  const { nodes } = await view.getGraph();
  assert.deepEqual(Object.keys(nodes[1].links), ['2']);
  for (const tag of tags) {
    assert.equal(nodes['tag:' + tag].label, tag);
    assert.deepEqual(Object.keys(nodes['tag:' + tag].links), ['1']);
  }
});

test('note ranges use parent publication years even when the parent row is collapsed', async () => {
  const older = new Paper(1, '2019', []), newer = new Paper(2, '2024-03-15', []);
  older.getNotes = () => [10];
  newer.getNotes = () => [20, 21];
  const old = new Note(10, ['old', 'shared'], older);
  const recent = new Note(20, ['shared', '2024'], newer, [10, 21]);
  const other = new Note(21, [], newer);
  const standalone = new Note(30, ['undated']);
  const prefs = { 'graphView.minYear': '2024', 'graphView.maxYear': '2024', 'graphView.scope': 'selected' };
  const { view, pane } = await graphFixture([older, newer, standalone], prefs, [old, recent, other]);
  view.mode = 'note';
  pane.selected = [newer];
  const selected = await view.getGraph();
  assert.deepEqual(Object.keys(selected.nodes).sort(), ['20', '21', 'tag:2024', 'tag:shared']);
  assert.equal(selected.nodes[20].year, 2024);
  assert.deepEqual(Object.keys(selected.nodes[20].links), ['21']);
  assert.deepEqual(Object.keys(selected.nodes['tag:shared'].links), ['20']);
  pane.selected = [older];
  assert.deepEqual(Object.keys((await view.getGraph(true)).nodes), []);
  prefs['graphView.scope'] = 'all';
  assert.deepEqual(Object.keys((await view.getGraph(true)).nodes).sort(), Object.keys(selected.nodes).sort());
  prefs['graphView.minYear'] = '';
  prefs['graphView.maxYear'] = '';
  const all = await view.getGraph(true);
  assert.equal(all.nodes[30].year, null);
  assert.deepEqual(Object.keys(all.nodes[20].links), ['10', '21']);
  assert.deepEqual(Object.keys(all.nodes['tag:shared'].links), ['10', '20']);
});

async function liveGraph(rows: Paper[]) {
  const timers: Array<() => void> = [], rendered: Array<{ nodes: Record<string, unknown> }> = [];
  let notify: ((...data: unknown[]) => void) | undefined, notifyTypes: string[] = [], notifyPriority: number | undefined, unregistered = 0;
  const pane = { selected: [] as Paper[], getSortedItems: () => rows, getSelectedItems: () => pane.selected };
  const addon = { api: {} as { refreshGraphView?: () => Promise<void> } };
  const ctx = await loadGraphView({ ZoteroPane: { itemsView: pane }, addon, getPref: key => key === 'graphView.mode' ? 'tag' : undefined,
    getFirstSelectedCollection: () => undefined, getFirstSelectedLibraryID: () => 1,
    registerNotify: (types, callback, priority) => { notifyTypes = [...types]; notify = callback; notifyPriority = priority; return () => { unregistered++; }; },
    // The item table never appears, so initialization waits and leaves the renderer to the test.
    document: { querySelectorAll: () => [], querySelector: () => null },
    window: { addEventListener() {}, removeEventListener() {}, setTimeout: fn => timers.push(fn), clearTimeout() {} },
    Zotero: { Item: Paper, Items: { get: id => rows.find(paper => paper.id === id) }, Promise: { delay: () => new Promise(() => {}) } } });
  const view = new ctx.GraphView();
  let builds = 0;
  const build = view.modeFunction.tag;
  view.modeFunction.tag = items => { builds++; return build(items); };
  Object.assign(view, { renderer: {}, container: { style: { display: '' }, remove() {} },
    setData: graph => rendered.push(graph), getItemDisplayText: item => `Paper ${item.id}` });
  const flush = () => new Promise(resolve => setImmediate(resolve));
  const select = async (...papers: Paper[]) => {
    pane.selected = papers; view.queueSelectionRefresh();
    while (timers.length) { timers.shift()!(); await flush(); }
  };
  return { view, addon, rendered, select, flush, notify: (...data: unknown[]) => notify!(...data),
    get builds() { return builds; }, get notifyTypes() { return notifyTypes; }, get notifyPriority() { return notifyPriority; },
    get unregistered() { return unregistered; } };
}

test('selection changes reuse the unfiltered graph while library changes and explicit refreshes rebuild it', async () => {
  const papers = [new Paper(1, '2020', ['x']), new Paper(2, '2021', ['x', 'y']), new Paper(3, '2022', ['y'])];
  const f = await liveGraph(papers);
  await f.addon.api.refreshGraphView!();
  await f.select(papers[0]); await f.select(papers[2]);
  assert.equal(f.builds, 1);
  assert.deepEqual(Object.keys(f.rendered.at(-1)!.nodes).sort(), ['2', '3', 'tag:y']);
  assert.deepEqual(f.notifyTypes, ['item', 'item-tag', 'collection-item']);
  papers[2].tags = ['x', 'y']; f.notify('add', 'item-tag', ['3-1'], {});
  await f.select(papers[0]);
  assert.equal(f.builds, 2);
  assert.deepEqual(Object.keys(f.rendered.at(-1)!.nodes).sort(), ['1', '2', '3', 'tag:x', 'tag:y']);
  // Related items and citation updates refresh explicitly and must see the change.
  await f.addon.api.refreshGraphView!();
  assert.equal(f.builds, 3);
  // Another collection or search lists other items and needs its own graph.
  papers.pop(); await f.select(papers[0]);
  assert.equal(f.builds, 4);
  f.view.destroy();
  assert.equal(f.unregistered, 1);
  assert.equal(f.view.rawGraph, undefined);
  assert.equal(f.addon.api.refreshGraphView, undefined);
});

test('a graph built before a library change or an explicit refresh does not replace the cached graph', async () => {
  const papers = [new Paper(1, '2020', ['x']), new Paper(2, '2021', ['x'])];
  const f = await liveGraph(papers);
  const build = f.view.modeFunction.tag, held: Array<() => void> = [];
  // A held build reads the tags when it starts and finishes only when released.
  const hold = () => { f.view.modeFunction.tag = items => { const graph = build(items); return new Promise(resolve => held.push(() => resolve(graph))); }; };
  const visible = () => Object.keys(f.rendered.at(-1)!.nodes).sort();
  hold(); await f.select(papers[0]);
  papers[1].tags = ['z']; f.notify('modify', 'item-tag', ['2-1'], {});
  held.shift()!(); await f.flush();
  f.view.modeFunction.tag = build; await f.select(papers[0]);
  assert.deepEqual(visible(), ['1']);
  f.notify('modify', 'item', [1], {});
  hold(); await f.select(papers[0]);
  // Citation data changes reach the graph only through an explicit refresh.
  f.view.modeFunction.tag = build; papers[1].tags = ['x'];
  await f.addon.api.refreshGraphView!();
  held.shift()!(); await f.flush();
  await f.select(papers[0]);
  assert.deepEqual(visible(), ['1', '2', 'tag:x']);
});

test('the cached graph is dropped before Zotero\'s item tree reacts to the same change', async () => {
  const f = await liveGraph([new Paper(1, '2020', ['x'])]);
  // Zotero's item tree observes with priority 50 and reselects an edited item, which refreshes the graph.
  assert.ok(f.notifyPriority !== undefined && f.notifyPriority < 50);
});

test('a graph build that finishes after destroy leaves nothing cached', async () => {
  const papers = [new Paper(1, '2020', ['x']), new Paper(2, '2021', ['x'])];
  const f = await liveGraph(papers);
  const build = f.view.modeFunction.tag, held: Array<() => void> = [];
  f.view.modeFunction.tag = items => { const graph = build(items); return new Promise(resolve => held.push(() => resolve(graph))); };
  const refresh = f.addon.api.refreshGraphView!();
  f.view.destroy();
  held.shift()!(); await refresh; await f.flush();
  assert.equal(f.view.rawGraph, undefined);
});

test('registerNotify passes an observer priority on to Zotero', async () => {
  const registered: unknown[][] = [];
  const ctx: vm.Context = { addon: { data: { alive: true } }, config: { addonRef: 'stylepersonal' },
    window: { addEventListener() {}, removeEventListener() {} },
    Zotero: { Notifier: { registerObserver: (...args) => { registered.push(args); return 'id'; }, unregisterObserver() {} } } };
  vm.runInNewContext(await script(new URL('../src/upstream/platform/zotero/notifier.ts', import.meta.url)), ctx);
  ctx.registerNotify(['item'], () => {});
  ctx.registerNotify(['item'], () => {}, 40);
  assert.deepEqual(registered.map(args => args.slice(1)), [[['item']], [['item'], 'stylepersonal', 40]]);
});

test('graph refresh updates open citation panels while selection-only refilters do not requery them', async () => {
  const papers = [new Paper(1, '2020', ['x']), new Paper(2, '2021', ['x'])];
  const f = await liveGraph(papers);
  let refreshes = 0;
  f.view.refreshCitationPanels = async () => { await f.flush(); refreshes++; };
  await f.addon.api.refreshGraphView!();
  assert.equal(refreshes, 1);
  await f.select(papers[1]);
  assert.equal(refreshes, 1);
  await f.addon.api.refreshGraphView!();
  assert.equal(refreshes, 2);
  f.view.destroy();
});
