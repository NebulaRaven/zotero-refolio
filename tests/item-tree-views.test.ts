import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { script } from './source.mts';
import { domFixture } from './dom-fixture.ts';
import { testGetString } from './localization.ts';

const load = (path: string) => script(new URL('../src/upstream/' + path, import.meta.url));
const sources = await Promise.all(['utils/ownedResource.ts', 'utils/zoteroPane.ts', 'utils/dom.ts', 'features/item-tree/viewGroupLogic.ts', 'features/item-tree/viewManager.ts'].map(load));
const prefKey = 'stylepersonal.viewGroups';
const plain = value => JSON.parse(JSON.stringify(value));
const settle = () => new Promise(resolve => setImmediate(resolve));

type ColumnPrefs = Record<string, { dataKey: string; hidden?: boolean; ordinal?: number; width?: number; sortDirection?: number }>;
/** The parts of Zotero's item tree that keep the columns, their settings and the sort order. */
class ItemsView {
  _columnPrefs: ColumnPrefs; _sortedColumn: any = null; outdated = false; sorts: string[] = []; tree: any = {};
  constructor(prefs: ColumnPrefs) { this._columnPrefs = prefs; this._resetColumns(); }
  _getColumnPrefs() { return this._columnPrefs; }
  _storeColumnPrefs(prefs: ColumnPrefs) { this._columnPrefs = prefs; this.outdated = true; }
  /** Zotero builds the columns again from the stored settings the next time anything asks for them. */
  get sortedColumn() { if (this.outdated) this._resetColumns(); return this._sortedColumn; }
  async _resetColumns() {
    this.outdated = false;
    const columns = Object.values(this._columnPrefs).map(column => ({ ...column }));
    for (const column of columns) if (column.sortDirection) this._sortedColumn = column;
    this.tree._columns = { _columns: columns.sort((a, b) => a.ordinal! - b.ordinal!), onResize() {} };
  }
  getSortField() { return this.sortedColumn.dataKey; }
  getSortDirection() { return this.sortedColumn.sortDirection; }
  async sort() { this.sorts.push(`${this.getSortField()} ${this.getSortDirection()}`); }
  async refreshAndMaintainSelection() {}
}
const columnPrefs = (sortKey: string, sortDirection: number, hidden: string[] = []): ColumnPrefs => Object.fromEntries(['title', 'date', 'rating'].map((dataKey, ordinal) =>
  [dataKey, { dataKey, ordinal, width: 100, hidden: hidden.includes(dataKey), ...(dataKey === sortKey ? { sortDirection } : {}) }]));

/** The view manager of one library tab whose toolbar elements carry the tab's id. */
async function manager(groups: object[], view = new ItemsView(columnPrefs('title', 1))) {
  const dom = domFixture(), { document } = dom;
  const element = (tag: string, id: string) => Object.assign(document.createElement(tag), { id });
  const toolbar = Object.assign(element('hbox', 'zotero-items-toolbar-tab2'), { removeChild: child => child.remove() });
  toolbar.append(element('toolbarbutton', 'add'), element('image', 'zotero-tb-search-spinner-tab2'), element('quick-search', 'zotero-tb-search-tab2'));
  Object.assign(document.defaultView, { document, setTimeout: callback => { timers.push(callback); return timers.length; }, clearTimeout() {}, confirm: () => true });
  const timers: Array<() => void> = [], picker = document.createElement('menupopup');
  document.querySelectorAll = () => [picker];
  const build = (options, node = document.createElement(options.tag)) => {
    for (const [name, value] of Object.entries<string>(options.attributes ?? {})) node.setAttribute(name, value);
    for (const { type, listener } of options.listeners ?? []) node.addEventListener(type, listener);
    node.append(...(options.children ?? []).map(child => build(child)));
    return node;
  };
  const libraryView = { itemsView: view, ownerDocument: document, getElement: id => toolbar.id === `${id}-tab2` ? toolbar : toolbar.children.find(child => child['id'] === `${id}-tab2`) ?? null };
  const prefs = new Map([[prefKey, JSON.stringify(groups)]]), observers = new Map<symbol, () => void>();
  const shortcuts = new Map<string, () => void>(), dialogs: any[] = [];
  const context: vm.Context = {
    config: { addonRef: 'stylepersonal' }, getString: testGetString, adjustDialogLayout() {}, listenShortcut() {}, ZoteroPane: { libraryView },
    registerShortcut: (value, callback) => { shortcuts.set(value, callback); return () => { if (shortcuts.get(value) === callback) shortcuts.delete(value); }; },
    addon: { data: { alive: true, patch: { _displayColumnPickerMenu: { data: [] } } } },
    Zotero: { Prefs: { get: key => prefs.get(key), set: (key, value) => { prefs.set(key, value); for (const observer of [...observers.values()]) observer(); },
      registerObserver: (key, handler) => { assert.equal(key, prefKey); const id = Symbol(key); observers.set(id, handler); return id; }, unregisterObserver: id => observers.delete(id) } },
    ztoolkit: { log: (...args) => { if (args.at(-1) instanceof Error) throw args.at(-1); }, UI: { createElement: (_doc, tag, options) => build({ ...options, tag }), appendElement: (options, parent) => parent.appendChild(build(options)) },
      Dialog: class { setDialogData(data) { dialogs.push(data); return this; } addButton() { return this; } addCell() { return this; } open() { return this; } } }
  };
  vm.createContext(context);
  for (const source of sources) vm.runInContext(source, context);
  const viewManager = new context.ViewManager(libraryView);
  await settle();
  const saved = () => JSON.parse(prefs.get(prefKey)!);
  /** Open the column menu and choose an action of a saved view. */
  const choose = (name: string, action: string) => {
    picker.replaceChildren();
    context.addon.data.patch._displayColumnPickerMenu.data[0](); timers.splice(0).forEach(callback => callback());
    const entry = picker.querySelectorAll('menu').find(menu => menu.getAttribute('label') === name)!;
    entry.querySelectorAll('menuitem').find(item => item.getAttribute('label') === testGetString(action))!.fire('command');
  };
  return { viewManager, view, toolbar, saved, choose, shortcuts, observers, dialogs, prefs: context.Zotero.Prefs };
}

test('applying a saved view restores its own sort order and leaves one sorted column', async () => {
  const view = new ItemsView(columnPrefs('date', -1));
  const { viewManager } = await manager([], view);
  const { title, rating } = columnPrefs('title', 1);
  await viewManager.switchViewGroup({ dataKeys: ['title', 'rating'], prefs: { title, rating } });
  const sorted = Object.values(view._columnPrefs).filter(column => column.sortDirection).map(column => column.dataKey);
  assert.deepEqual(sorted, ['title']);
  assert.deepEqual(view.sorts, ['title 1']);
  assert.equal(view._columnPrefs.date.hidden, true);
});

test('applying a view that sorts the same column the other way sorts the list again', async () => {
  const view = new ItemsView(columnPrefs('title', 1));
  const { viewManager } = await manager([], view);
  await viewManager.switchViewGroup({ dataKeys: ['title', 'date'], prefs: columnPrefs('title', -1) });
  assert.deepEqual(view.sorts, ['title -1']);
  await viewManager.switchViewGroup({ dataKeys: ['title', 'date'], prefs: columnPrefs('title', -1) });
  assert.deepEqual(view.sorts, ['title -1'], 'an unchanged order is not sorted again');
});

test('a view saved without a sort order keeps the current one, even if two columns are marked', async () => {
  const view = new ItemsView({ ...columnPrefs('date', -1), title: { ...columnPrefs('title', 1).title } });
  const { viewManager } = await manager([], view);
  await viewManager.switchViewGroup({ dataKeys: ['title', 'rating'], prefs: {} });
  assert.deepEqual(plain(Object.values(view._columnPrefs).map(column => column.sortDirection ?? null)), [null, -1, null]);
  assert.deepEqual(view.sorts, []);
});

test('the view switcher sits before the search box of its own library tab', async () => {
  const { toolbar, viewManager } = await manager([]);
  assert.deepEqual(toolbar.children.map(child => child.id || child.localName), ['add', 'div', 'spacer', 'zotero-tb-search-spinner-tab2', 'zotero-tb-search-tab2']);
  viewManager.destroy();
  assert.equal(toolbar.children.length, 3);
});

test('removing or updating a view keeps other views with the same columns', async () => {
  const group = (name: string, width: number) => ({ name, position: '', content: '', shortcut: '', dataKeys: ['title'], prefs: { title: { dataKey: 'title', width } } });
  const narrow = group('Narrow', 50), wide = group('Wide', 400), other = { ...group('Other', 90), dataKeys: ['date'] };
  const removal = await manager([narrow, wide, other]);
  removal.choose('Narrow', 'remove');
  assert.deepEqual(removal.saved(), [wide, other]);

  const update = await manager([narrow, wide, other]);
  update.choose('Wide', 'update');
  assert.deepEqual(update.saved(), [narrow, wide, other], 'Opening the dialog changed the saved views');
  Object.assign(update.dialogs[0], { name: 'Widest', _lastButtonId: 'addUpdate' }); update.dialogs[0].unloadCallback();
  assert.deepEqual(update.saved(), [narrow, other, { ...wide, name: 'Widest' }]);
});

test('view shortcuts follow the saved views without a restart', async () => {
  const group = (name: string, shortcut: string, dataKeys = ['title']) => ({ name, shortcut, dataKeys });
  const { viewManager, shortcuts, observers, prefs, view } = await manager([group('A', 'Ctrl + 1'), group('B', 'Ctrl + 2')]);
  assert.deepEqual([...shortcuts.keys()], ['Ctrl + 1', 'Ctrl + 2']);
  prefs.set(prefKey, JSON.stringify([group('A', 'Ctrl + 3', ['date']), group('C', '')]));
  assert.deepEqual([...shortcuts.keys()], ['Ctrl + 3']);
  shortcuts.get('Ctrl + 3')!(); await settle();
  assert.deepEqual(Object.values(view._columnPrefs).filter(column => !column.hidden).map(column => column.dataKey), ['date']);
  viewManager.destroy();
  assert.equal(shortcuts.size, 0);
  assert.equal(observers.size, 0);
});
