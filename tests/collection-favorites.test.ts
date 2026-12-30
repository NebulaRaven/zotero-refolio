import { testGetString } from './localization.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { script } from './source.mts';
import { pageFixture, type RenderedProps } from './page-fixture.ts';

const source = (file: string) => new URL('../src/upstream/' + file, import.meta.url);
const favouritesKey = 'stylepersonal.collectionItem.favoriteKeys';
interface MenuEntry { l10nID: string; menus: MenuEntry[]; onShowing(event: undefined, context: object): void; onCommand(event: undefined, context: object): void }

async function favouritesFixture(favourites: Array<{ type: string; key: string; libraryID: number }>) {
  const { document, page, UI, create } = pageFixture();
  class Search { objectType = 'search'; libraryID = 1; parentKey = ''; id: number; key: string; name: string; found: number[];
    constructor(id: number, key: string, name: string, found: number[]) { this.id = id; this.key = key; this.name = name; this.found = found; }
    async search() { return this.found; } }
  const collection = (id: number, key: string, name: string, own: number[], nested: number[] = []) => ({ objectType: 'collection', libraryID: 1, parentKey: '', id, key, name, own,
    getChildItems() { return this.own; }, getDescendents() { return [...this.own, ...nested].map(id => ({ id })); } });
  const a = collection(1, 'AAA', 'First', [1], [2, 3]), b = collection(2, 'BBB', 'Second', [4]), search = new Search(3, 'SSS', 'Unread', [1, 2]);
  const collections = new Map([[a.key, a], [b.key, b]]), searches = new Map([[search.key, search]]);
  const prefs: Record<string, unknown> = { [favouritesKey]: JSON.stringify(favourites) }, observers = new Map<string, () => void>(), timers: Array<() => void> = [];
  const menus: RenderedProps[][] = [], registered: MenuEntry[] = []; let notify: Function = assert.fail, types: string[] = [];
  page.append(create({ tag: 'div', id: 'zotero-collections-tree-container' }));
  const settle = () => new Promise(resolve => setImmediate(resolve));
  const lookup = (map: Map<string, object>) => ({ getByLibraryAndKey: (_libraryID: number, key: string) => map.get(key) ?? false, getByLibraryAndKeyAsync: async (_libraryID: number, key: string) => map.get(key) ?? false });
  const ctx: vm.Context = { getString: testGetString, config: { addonRef: 'stylepersonal' }, createCollectionItemCountClassNames: () => ({}), document, ztoolkit: { UI, log: () => {} },
    window: { setTimeout: (fn: () => void) => timers.push(fn), clearTimeout() {} }, getPref: () => undefined, setPref() {}, isEnabel: () => true,
    registerNotify: (names: string[], callback: Function) => { types = names; notify = callback; return () => { notify = assert.fail; }; },
    spRegisterMenu: (options: { menus: MenuEntry[] }) => { registered.push(...options.menus[0].menus); return () => registered.splice(0); },
    buildMenuPopup: (_position: object, children: RenderedProps[]) => menus.push(children),
    requireCollectionsView: () => ({}), getFirstSelectedCollectionOrSearch: () => a,
    Zotero: { Search, Collections: lookup(collections), Searches: lookup(searches), Libraries: { get: () => ({ name: 'My Library' }) },
      Prefs: { get: (key: string) => prefs[key], set: (key: string, value: unknown) => { prefs[key] = value; observers.get(key)?.(); },
        registerObserver: (key: string, callback: () => void) => { observers.set(key, callback); return key; }, unregisterObserver: (key: string) => observers.delete(key) } } };
  for (const file of ['features/collections/collectionItemCountData.ts', 'features/collections/collectionTree.ts']) vm.runInNewContext(await script(source(file)), ctx);
  const stop = await ctx.favoriteCollections();
  const rows = () => page.querySelectorAll('#rows .item'), text = (node: object | null) => (node as { innerText: string }).innerText;
  /** The visible state of a menu entry opened on these collection tree rows. */
  const shows = (entry: MenuEntry, context: object) => { let visible: boolean | undefined; entry.onShowing(undefined, { ...context, setVisible: (value: boolean) => { visible = value; } }); return visible; };
  return { a, b, search, collections, prefs, observers, stop, rows, shows, registered, types: () => types, panel: () => rows().map(row => `${text(row.querySelector('.name'))}:${text(row.querySelector('.count'))}`).join(' '),
    /** An event at a time when no other one is being held back. */
    async change(event: string, type: string) { timers.splice(0).forEach(fn => fn()); notify(event, type, []); await settle(); },
    async setPref(key: string, value: unknown) { timers.splice(0).forEach(fn => fn()); prefs[key] = value; observers.get(key)?.(); await settle(); } };
}

test('favourites follow names and counts in place', async () => {
  const host = await favouritesFixture([{ type: 'collection', key: 'AAA', libraryID: 1 }, { type: 'search', key: 'SSS', libraryID: 1 }]);
  assert.equal(host.panel(), 'First:1 Unread:2'); const rows = host.rows();
  host.a.own = [1, 9]; await host.change('add', 'collection-item'); assert.equal(host.panel(), 'First:2 Unread:2');
  host.search.found = []; await host.change('modify', 'item'); assert.equal(host.panel(), 'First:2 Unread:0');
  host.a.name = 'Renamed'; await host.change('modify', 'collection'); assert.equal(host.panel(), 'Renamed:2 Unread:0');
  assert.equal((host.rows()[0] as unknown as { title: string }).title, 'My Library/Renamed');
  // The number is the one the collection tree shows, subcollections included when Zotero shows their items.
  await host.setPref('recursiveCollections', true); assert.equal(host.panel(), 'Renamed:4 Unread:0');
  assert.deepEqual(host.rows(), rows);
  host.collections.delete('AAA'); await host.change('delete', 'collection'); assert.equal(host.panel(), 'Unread:0');
  host.stop(); assert.equal(host.rows().length, 0); assert.equal(host.observers.size, 0);
});

test('the favourites menu acts on the collection it was opened on', async () => {
  const host = await favouritesFixture([]);
  const [add, remove] = host.registered, on = (ref: object) => ({ collectionTreeRows: [{ ref }] });
  // Zotero 11 leaves another row selected when a collection is right-clicked.
  add.onCommand(undefined, on(host.b));
  assert.deepEqual(JSON.parse(String(host.prefs[favouritesKey])), [{ type: 'collection', key: 'BBB', libraryID: 1 }]);
  assert.deepEqual([host.shows(add, on(host.b)), host.shows(remove, on(host.b))], [false, true]);
  assert.deepEqual([host.shows(add, on(host.a)), host.shows(remove, on(host.a))], [true, false]);
  assert.deepEqual([host.shows(add, on({ libraryID: 1 })), host.shows(remove, on({ libraryID: 1 }))], [false, false]);
  remove.onCommand(undefined, on(host.b)); assert.equal(host.prefs[favouritesKey], '[]');
});
