import { testGetString } from './localization.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { script } from './source.mts';
import { pageFixture, type RenderedProps } from './page-fixture.ts';

async function loadCollectionTree(locale: string) {
  const ctx: vm.Context = { getString: testGetString, config: { addonRef: 'stylepersonal' }, createCollectionItemCountClassNames: () => ({}),
    Zotero: { localeCompare: new Intl.Collator(locale, { numeric: true, sensitivity: 'base' }).compare } };
  vm.runInNewContext(await script(new URL('../src/upstream/features/collections/collectionTree.ts', import.meta.url)), ctx);
  return ctx;
}

test('collection names sort in the interface language order', async () => {
  const ctx = await loadCollectionTree('zh-CN');
  const names = ['张三', '阿里', '李四', 'b', 'A'].map(name => ({ name }));
  const sorted = names.slice().sort(ctx.sortFunctions['Collection Name (A-Z)']).map(row => row.name);
  // Chinese collation orders Han characters by pinyin, before Latin letters, and ignores case.
  assert.deepEqual(sorted, ['阿里', '李四', '张三', 'A', 'b']);
  assert.deepEqual(names.slice().sort(ctx.sortFunctions['Collection Name (Z-A)']).map(row => row.name), sorted.reverse());
});

test('every collection sort option shows a translated label and keeps its saved value', async () => {
  const ctx = await loadCollectionTree('en-US');
  const labels = Object.keys(ctx.sortFunctions).map(value => ctx.collectionSortLabel(value));
  assert.deepEqual(labels, ['No sorting', 'Collection name (A–Z)', 'Collection name (Z–A)', 'Item count (low to high)', 'Item count (high to low)']);
});

const source = (file: string) => new URL('../src/upstream/' + file, import.meta.url);
/** The collection tree of one library pane: rows in the order getChildren() gives, and a selection as VirtualizedTable keeps it. */
function tree(children: () => Array<{ id: number }>) {
  let rows: Array<{ id: string }> = [];
  const load = () => { rows = [{ id: 'L1' }, ...children().map(({ id }) => ({ id: 'C' + id }))]; };
  const view = { reloads: 0, selection: { selected: new Set([0]), focused: 0, pivot: 0, selectEventsSuppressed: false }, visible: -1,
    async reload() { this.reloads++; this.selection.selectEventsSuppressed = true; load(); }, getRow: (index: number) => rows[index],
    getRowIndexByID: (id: string) => { const index = rows.findIndex(row => row.id === id); return index < 0 ? false : index; },
    ensureRowIsVisible(index: number) { this.visible = index; }, order: () => rows.map(row => row.id).join(' '),
    selectedIDs() { return [...this.selection.selected].map(index => rows[index].id).join(' '); } };
  load(); return view;
}
async function sortFixture(version: 10 | 11, prefs: Record<string, unknown> = {}) {
  const { document, page, UI, create } = pageFixture();
  const collection = (id: number, name: string, own: number[], nested: number[] = []) => ({ id, name, getChildItems: () => own,
    getDescendents: () => [...own, ...nested].map(id => ({ id })) });
  const collections = [collection(1, 'b', [1, 2]), collection(2, 'c', [1], [1, 2, 3]), collection(3, 'a', [])];
  class CollectionTreeRow { getChildren() { return collections; } }
  const children = () => new CollectionTreeRow().getChildren() as typeof collections, menus: RenderedProps[][] = [];
  page.append(create({ tag: 'toolbar', id: 'zotero-collections-toolbar', children: [{ tag: 'spacer' }] }));
  const ctx: vm.Context = { getString: testGetString, config: { addonRef: 'stylepersonal' }, createCollectionItemCountClassNames: () => ({}), document, ztoolkit: { UI },
    getPref: (key: string) => prefs['stylepersonal.' + key], isEnabel: (key: string) => key === 'sortCollectionItem', waitForCollectionsViewReady: async () => {},
    buildMenuPopup: (_position: object, children: RenderedProps[]) => menus.push(children),
    Zotero: { localeCompare: new Intl.Collator('en').compare, CollectionTreeRow, Prefs: { get: (key: string) => prefs[key], set: (key: string, value: unknown) => { prefs[key] = value; } } } };
  for (const file of ['utils/ownedResource.ts', 'features/collections/collectionItemCountData.ts', 'features/collections/collectionTree.ts']) vm.runInNewContext(await script(source(file)), ctx);
  // Zotero draws its trees before the plugin starts.
  const views = Array.from({ length: version === 11 ? 3 : 1 }, () => tree(children)), [view] = views;
  ctx.requireCollectionsView = () => view;
  ctx.Zotero.getMainWindows = () => version === 11
    ? [{ ZoteroPane: { libraryViews: [{ loaded: true, collectionsView: views[0] }, { loaded: true, collectionsView: views[1] }, { loaded: false, collectionsView: undefined }] } }, { ZoteroPane: { libraryViews: [{ loaded: true, collectionsView: views[2] }] } }]
    : [{ ZoteroPane: { collectionsView: view } }];
  const items = () => { page.querySelector('.zotero-tb-collection-sort')!.fire('click', { screenX: 0, screenY: 0 }); return menus.at(-1)!; };
  return { ctx, prefs, view, views, start: () => ctx.initCollectionTree(), checked: () => items().filter(item => item.attributes!.checked !== undefined).map(item => item.attributes!.label),
    choose: (key: string) => items().find(item => item.attributes!.label === testGetString(key))!.listeners![0].listener() };
}

for (const version of [10, 11] as const) test(`choosing a sort order reorders every open tree at once and keeps the selection in Zotero ${version}`, async () => {
  const { view, views, start, choose, checked } = await sortFixture(version);
  const stop = await start();
  assert.equal(view.order(), 'L1 C1 C2 C3'); assert.equal(view.reloads, 0); assert.deepEqual([...checked()], [testGetString('ui-collection-sort-none')]);
  view.selection.selected = new Set([1, 2]); view.selection.focused = view.selection.pivot = 2;
  await choose('ui-collection-sort-name-ascending');
  assert.deepEqual(views.map(view => view.order()), views.map(() => 'L1 C3 C1 C2'));
  assert.equal(view.selectedIDs(), 'C1 C2'); assert.deepEqual([view.selection.focused, view.selection.pivot, view.visible], [3, 3, 3]);
  assert.equal(view.selection.selectEventsSuppressed, false);
  assert.deepEqual([...checked()], [testGetString('ui-collection-sort-name-ascending')]);
  await choose('ui-collection-sort-none'); assert.equal(view.order(), 'L1 C1 C2 C3'); assert.equal(view.selectedIDs(), 'C1 C2');
  stop();
});

test('collections sort by the item counts shown beside them', async () => {
  const { prefs, view, start, choose } = await sortFixture(10);
  await start();
  await choose('ui-collection-sort-count-descending'); assert.equal(view.order(), 'L1 C1 C2 C3');
  prefs.recursiveCollections = true;
  await choose('ui-collection-sort-count-descending'); assert.equal(view.order(), 'L1 C2 C1 C3');
  await choose('ui-collection-sort-count-ascending'); assert.equal(view.order(), 'L1 C3 C1 C2');
});

test('a saved sort order applies to the tree Zotero has already drawn', async () => {
  const { view, start } = await sortFixture(10, { 'stylepersonal.collectionItem.sortBy': 'Collection Name (Z-A)' });
  view.selection.selected = new Set([1]); view.selection.focused = 1;
  assert.equal(view.order(), 'L1 C1 C2 C3'); await start();
  assert.equal(view.order(), 'L1 C2 C1 C3'); assert.equal(view.selectedIDs(), 'C1');
});
