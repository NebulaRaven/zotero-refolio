import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { script } from './source.mts';
import { domFixture } from './dom-fixture.ts';
import { testGetString } from './localization.ts';

const load = (path: string) => script(new URL('../src/upstream/' + path, import.meta.url));
const sources = await Promise.all(['utils/ownedResource.ts', 'utils/zoteroPane.ts', 'utils/keyedTaskGate.ts', 'platform/zotero/patches.ts', 'features/item-tree/ratingTags.ts',
  'features/item-tree/itemBoxPatchRegistry.ts', 'features/item-tree/columnFieldPicker.ts', 'features/item-tree/itemTreeRenderPatch.ts', 'features/item-tree/itemTreeColumns.ts'].map(load));

class Item {
  extra = ''; type = 'regular'; saved = 0; libraryID = 1; tags: Array<{ tag: string }> = [];
  attachment: Item | false = false; parentItem?: Item;
  id: number;
  constructor(id: number, properties: Partial<Item> = {}) { this.id = id; Object.assign(this, properties); }
  isRegularItem() { return this.type === 'regular'; }
  isAttachment() { return this.type === 'attachment'; }
  isEditable() { return true; }
  getField() { return this.extra; }
  // Zotero refuses a non-empty value for a field the item type does not have.
  setField(name: string, value: string) { if (value && !this.isRegularItem()) throw new Error(`'${name}' is not a valid field`); this.extra = value; }
  getNotes() { return []; }
  getTags() { return this.tags.map(tag => ({ ...tag })); }
  addTag(tag: string) { this.tags.push({ tag }); }
  removeTag(tag: string) { this.tags = this.tags.filter(entry => entry.tag !== tag); }
  async getBestAttachment() { return this.attachment; }
  getAnnotations() { return []; }
  async saveTx() { this.saved++; }
}

/** Zotero wraps the callbacks of plugin columns, which passes their arguments on but not `this`. */
const pluginOptions = options => Object.fromEntries(Object.entries<any>(options).map(([key, value]) =>
  [key, typeof value === 'function' ? (...args) => value(...args) : value]));

/** The item tree class with Zotero's column registry, a small DOM and one selected row. */
async function host(prefs: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) {
  const dom = domFixture();
  const columns = new Map<string, any>(), colors = new Map<number, Map<string, { color: string }>>(), scheduled: Array<() => unknown> = [];
  const build = (options, node = dom.document.createElement(options.tag ?? 'div')) => {
    node.className = (options.classList ?? []).join(' ');
    Object.assign(node.style, options.styles); Object.assign(node, options.properties);
    for (const [name, value] of Object.entries(options.attributes ?? {})) node.setAttribute(name, value);
    for (const { type, listener } of options.listeners ?? []) node.addEventListener(type, listener);
    node.append(...(options.children ?? []).map(child => build(child, node.ownerDocument.createElement(child.tag))));
    return node;
  };
  const extraField = (item: Item, key: string) => item.getField().split('\n').find(line => line.startsWith(`${key}: `))?.slice(key.length + 2);
  const context: vm.Context = {
    getPref: key => prefs[key], setPref: (key, value) => { prefs[key] = value; }, getString: testGetString, config: { addonRef: 'stylepersonal', prefsPrefix: 'refolio' },
    import_dayjs: { default: { extend() {}, locale() {} } }, import_relativeTime: {}, import_utc: {}, getDayjsLocale: () => 'en',
    addon: { data: { alive: true, patch: {} }, api: {} }, document: dom.document, registerNotify: () => () => {}, escapeExceptAllowedTags: text => text,
    getColoredTags: (item: Item) => item.getTags().flatMap(({ tag }) => { const entry = colors.get(item.libraryID)?.get(tag); return entry ? [{ tag, ...entry }] : []; }),
    unregisterItemTreeColumnIfRegistered() {}, window: { screenX: 0, screenY: 0 },
    ColorRNA_default: class { rgb() { return [1, 2, 3]; } HSL(value?) { return value ? { getHex: () => '#123' } : [0, 0, 0]; } },
    Zotero: { locale: 'en', isWin: false, Item, Libraries: { userLibraryID: 1 }, Prefs: { get: () => undefined }, getMainWindows: () => [],
      Tags: { getColor: (library, tag) => colors.get(library)?.get(tag) ?? false, getColors: async library => colors.get(library) ?? new Map(),
        setColor: async (library, tag, color) => { if (!colors.has(library)) colors.set(library, new Map()); colors.get(library)!.set(tag, { color }); } },
      ItemTreeManager: { registerColumn: options => { columns.set(options.dataKey, pluginOptions(options)); return options.dataKey; } } },
    ztoolkit: { log() {}, UI: { createElement: (doc, tag, options = {}) => build(options, doc.createElement(tag)),
        appendElement: (options, parent) => parent.appendChild(build(options, parent.ownerDocument.createElement(options.tag))),
        insertElementBefore: (options, target) => target.parentElement.insertBefore(build(options, target.ownerDocument.createElement(options.tag)), target) },
      ExtraField: { getExtraField: extraField, setExtraField: async (item: Item, key: string, value: string) => {
        item.setField('extra', [...item.getField().split('\n').filter(line => line && !line.startsWith(`${key}: `)), ...(value ? [`${key}: ${value}`] : [])].join('\n')); } } },
    ...extra
  };
  vm.createContext(context);
  for (const source of sources) vm.runInContext(source, context);
  const tree = Object.assign(Object.create(context.ItemTree.prototype), { active: true, cleanups: [], timers: new Set(), patchRenderCell: [], pageNumCacheKeys: [],
    cache: { pdfPageNum: {} }, infoBoxes: new Set(), infoBoxRows: new Set(), patchSetting() {}, patchItemBox() {}, scheduleTimeout: fn => { scheduled.push(fn); } });
  /** Draw one cell through Zotero's item tree with the plugin's render patch installed. */
  class ZoteroItemTree {
    row: unknown; selected: boolean; document: Document;
    constructor(row, { selected = true, document = dom.document } = {}) { this.row = row; this.selected = selected; this.document = document; }
    get selection() { return { isSelected: () => this.selected }; }
    getRow() { return { ref: this.row }; }
    _renderCell(index, data, column, isFirstColumn) { return column.renderCell.apply(this, [index, data, column, isFirstColumn, this.document]); }
  }
  context.installItemTreeRenderPatch(ZoteroItemTree.prototype, tree.patchRenderCell, () => true);
  const draw = (key: string, item, view = {}, index = 0) => {
    const column = columns.get(key);
    const cell = new ZoteroItemTree(item, view)._renderCell(index, column.dataProvider(item, key), { ...column, className: key }, false);
    const row = cell.ownerDocument.createElement('div'); row.className = 'row'; row.append(cell);
    return cell;
  };
  const runScheduled = async () => { for (const fn of scheduled.splice(0)) await fn(); };
  return { dom, tree, context, columns, colors, draw, scheduled, runScheduled };
}
const patchedCell = (dom, key: string, firstColumn = false) => {
  const cell = dom.document.createElement('span'); cell.className = `cell ${key}`; cell.innerText = 'native';
  if (firstColumn) {
    const text = dom.document.createElement('span'); text.className = 'cell-text'; text.innerText = 'native';
    const icon = dom.document.createElement('span'); icon.className = 'item-icon';
    cell.append(icon, text); cell.classList.add('first-column');
  }
  return cell;
};

test('items with the same value in a column give Zotero equal sort values', async () => {
  const { tree, columns, colors } = await host({ 'function.annotationColumn.enable': true, 'publicationTagsColumn.sortBy': 'sci', 'publicationColumn.fields': 'publicationTitle' }, {
    getPublicationTitle: (item: Item) => `Journal ${item.id}`, spGetAutomaticJournalRanks: () => ({}), easyscholar_default: { sci: () => ({ rank: 1 }) },
    // The other index is shown in the cell and not part of the chosen order.
    spGetJournalRanks: (_storage: unknown, title: string) => ({ sci: 'Q1', pku: title }) });
  tree.localStorage = { lock: { promise: Promise.resolve() } };
  colors.set(1, new Map([['/Reading', { color: '#ff0000' }], ['1', { color: '#00ff00' }], ['2', { color: '#0000ff' }]]));
  for (const key of ['rating', 'status', 'remark', 'annotation', 'tags', 'publicationTags']) await tree[key]();
  const twin = (id: number, tag = '1') => new Item(id, { extra: 'rate: 4\nremark: same', tags: [{ tag: '/Reading' }, { tag }] });
  tree.setCachedPageNum(1, 12); tree.setCachedPageNum(2, 12);
  for (const [key, { dataProvider }] of columns) assert.equal(dataProvider(twin(1), key), dataProvider(twin(2), key), key);
  assert.match(columns.get('rating').dataProvider(twin(1), 'rating'), /^4\n/);
  assert.notEqual(columns.get('tags').dataProvider(twin(1), 'tags'), columns.get('tags').dataProvider(twin(2, '2'), 'tags'), 'Items with the same colored tag are listed together');
});

test('an item without a status or remark has an empty sort value and still draws an editable cell', async () => {
  const { tree, columns, draw } = await host();
  await tree.status(); await tree.remark();
  const item = new Item(1);
  assert.equal(columns.get('status').dataProvider(item, 'status'), '');
  assert.equal(columns.get('remark').dataProvider(item, 'remark'), '');
  assert.equal(draw('status', item).listeners.get('click')?.size, 1);
  assert.equal(draw('remark', item).querySelector('editable-text')?.value, '');
  const deletedCollection = { name: 'Deleted' };
  assert.equal(draw('status', deletedCollection).listeners.size, 0);
  assert.equal(draw('remark', deletedCollection).children.length, 0);
});

test('date columns draw the given row and leave rows without a date as Zotero drew them', async () => {
  const { dom, tree } = await host({ 'dateAddedColumn.dateType': 'absolute', 'dateAddedColumn.format': 'YYYY' },
    { ZoteroPane: { itemsView: { getRow: () => ({ ref: { dateAdded: 'active view' } }) } }, spDisplayDate: (_dayjs, value) => ({ format: () => `shown ${value}` }),
      import_dayjs: { default: { extend() {}, locale() {}, utc: () => ({}) } } });
  await tree.dateAdded();
  const { renderCell } = tree.patchRenderCell.find(patch => patch.key === 'dateAdded');
  assert.equal(renderCell(patchedCell(dom, 'dateAdded'), 0, { dateAdded: 'background row' }).innerText, 'shown background row');
  assert.equal(renderCell(patchedCell(dom, 'dateAdded'), 0, { name: 'Deleted collection' }).innerText, 'native');
  assert.equal(renderCell(patchedCell(dom, 'dateAdded'), 0, undefined).innerText, 'native');
});

test('the journal column keeps the item type icon when it comes first', async () => {
  const { dom, tree } = await host({}, { getPublicationTitle: () => 'Nature' });
  await tree.publication();
  const cell = tree.patchRenderCell[0].renderCell(patchedCell(dom, 'publicationTitle', true), 0, new Item(1));
  assert.ok(cell.querySelector('.item-icon'));
  assert.equal(cell.querySelector('.cell-text').innerText, 'Nature');
  assert.equal(cell.innerText, 'native', 'Writing the whole cell would drop its icon');
});

/** Open the status menu of an item and return its entries. */
async function statusMenu(fixture: Awaited<ReturnType<typeof host>>, item: Item, view = {}) {
  const { dom, context, tree, draw } = fixture;
  const popup = dom.document.createElement('menupopup');
  let shownAt;
  context.buildMenuPopup = (position, children) => { shownAt = position; popup.append(...children.map(({ tag }) => dom.document.createElement(tag))); return popup; };
  await tree.status();
  for (const listener of draw('status', item, view).listeners.get('click')) await listener();
  const entries = popup.querySelectorAll('menuitem');
  const run = async entry => { for (const listener of entry.listeners.get('command')) await listener(); };
  return { shownAt, labels: entries.map(entry => entry.getAttribute('label')), create: () => run(entries.at(-1)) };
}

test('the status menu offers the statuses of the library the item is in', async () => {
  const fixture = await host({}, { getFirstSelectedLibraryID: () => 1 });
  fixture.colors.set(1, new Map([['/Mine', { color: '#ff0000' }]]));
  fixture.colors.set(2, new Map([['/Group', { color: '#00ff00' }]]));
  const { labels } = await statusMenu(fixture, new Item(1, { libraryID: 2 }));
  assert.deepEqual(labels, ['Group', testGetString('ui-new')]);
});

test('a new status replaces the old one once its color is stored', async () => {
  const fixture = await host();
  fixture.colors.set(1, new Map([['/Old', { color: '#ff0000' }]]));
  const item = new Item(1, { tags: [{ tag: '/Old' }, { tag: 'topic' }] });
  const { create } = await statusMenu(fixture, item);
  const answers = [' Fresh ', '#123456'];
  fixture.context.window.prompt = () => answers.shift();
  item.saveTx = async () => { assert.ok(fixture.colors.get(1)!.has('/Fresh'), 'The item was saved before its status had a color'); item.saved++; };
  await create();
  assert.deepEqual(item.tags.map(({ tag }) => tag), ['topic', '/Fresh']);
  assert.equal(item.saved, 1);
});

test('cancelling either prompt for a new status ends without a message or a change', async () => {
  for (const answers of [[null], ['  '], ['Fresh', null]]) {
    const fixture = await host();
    const item = new Item(1), { create } = await statusMenu(fixture, item);
    const expected = answers.length;
    let prompts = 0;
    fixture.context.window.prompt = () => { prompts++; return answers.shift(); };
    fixture.context.window.alert = () => assert.fail('Cancelling showed an error');
    await create();
    assert.equal(prompts, expected);
    assert.deepEqual([item.tags, item.saved], [[], 0]);
  }
});

const clickStar = async (cell, index: number) => { for (const listener of cell.querySelectorAll('.star')[index].listeners.get('click')) await listener(); };
test('rows that cannot store a rating show no stars to click', async () => {
  const prefs: Record<string, unknown> = { 'ratingColumn.storage': 'extra' };
  const { tree, draw } = await host(prefs);
  await tree.rating();
  const note = new Item(1, { type: 'note' }), readOnly = new Item(2), paper = new Item(3);
  readOnly.isEditable = () => false;
  assert.equal(draw('rating', note).querySelectorAll('.star').length, 0);
  assert.equal(draw('rating', readOnly).querySelectorAll('.star').length, 0);
  await clickStar(draw('rating', paper), 3);
  assert.equal(paper.extra, 'rate: 4');
  // Tags work on every item type.
  prefs['ratingColumn.storage'] = 'tag';
  await clickStar(draw('rating', note), 1);
  assert.deepEqual(note.tags, [{ tag: '⭐⭐' }]);
});

test('saving a remark leaves the other Extra lines alone', async () => {
  const { tree, draw } = await host();
  await tree.remark();
  const item = new Item(1, { extra: 'remarks from reviewer: keep\nremark: first\n\nremarkable result\nremark:no space' });
  const save = async (value: string) => {
    const input = draw('remark', item).querySelector('editable-text');
    input.value = value;
    for (const listener of input.listeners.get('change')) await listener();
  };
  await save('second');
  assert.equal(item.extra, 'remark: second\nremarks from reviewer: keep\n\nremarkable result\nremark:no space');
  await save('');
  assert.equal(item.extra, 'remarks from reviewer: keep\n\nremarkable result\nremark:no space');
});

test('the annotation column fills in once a PDF arrives or is indexed', async () => {
  let notify; const redrawn: number[] = [], items = new Map<number, Item>(), pages = new Map<number, { total: number | null }>();
  const view = { invalidateRowCache() {}, getRowIndexByID: id => id * 10, tree: { invalidateRow: row => { redrawn.push(row); } } };
  const fixture = await host({ 'function.annotationColumn.enable': true }, { registerNotify: (_types, callback) => { notify = callback; return () => {}; } });
  Object.assign(fixture.context.Zotero, { getMainWindows: () => [{ ZoteroPane: { itemsView: view } }], Items: { get: id => items.get(id) ?? false },
    FullText: { getPages: async id => pages.get(id) ?? false } });
  await fixture.tree.annotation();
  const paper = new Item(1), pdf = new Item(2, { type: 'attachment', parentItem: paper });
  items.set(1, paper).set(2, pdf);
  const value = () => fixture.columns.get('annotation').dataProvider(paper, 'annotation');
  assert.equal(value(), '0\nfalse');
  await fixture.runScheduled();
  assert.deepEqual(redrawn, []);
  value();
  assert.equal(fixture.scheduled.length, 0, 'An item without pages was looked up again');

  paper.attachment = pdf; pages.set(2, { total: 7 });
  await notify('refresh', 'item', [2]); await fixture.runScheduled();
  assert.equal(value(), '7\n{"pageNum":7}');
  assert.deepEqual(redrawn, [10]);

  await notify('modify', 'item', [1, 2]); assert.equal(fixture.scheduled.length, 1); await fixture.runScheduled();
  assert.deepEqual(redrawn, [10], 'An unchanged page count redrew the row');

  paper.attachment = false;
  await notify('modify', 'item', [2]); await fixture.runScheduled();
  assert.equal(value(), '0\nfalse');
  assert.deepEqual(redrawn, [10, 10]);
});

test('resetting a column setting takes effect only when the settings are applied', async () => {
  const prefs: Record<string, unknown> = { 'ratingColumn.selectedStar': 'X' };
  const defaultBranch = { PREF_BOOL: 128, PREF_INT: 64, getPrefType: () => 32, getStringPref: key => key === 'ratingColumn.selectedStar' ? '⭐' : assert.fail(key) };
  for (const button of ['cancel', 'set']) {
    let dialogData, reset; const refreshes: number[] = [];
    const fixture = await host(prefs, { adjustDialogLayout() {}, Services: { prefs: { getDefaultBranch: () => defaultBranch } } });
    const { dom, context, tree } = fixture;
    context.Zotero.getMainWindows = () => [{ ZoteroPane: { itemsView: { refreshAndMaintainSelection: () => refreshes.push(1) } } }];
    const input = dom.document.createElement('input'); input.setAttribute('data-prop', 'value'); input.value = 'X';
    const popup = dom.document.createElement('menupopup'), head = dom.document.createElement('div'); head.className = 'rating';
    dom.document.querySelectorAll = () => [popup];
    context.addon.data.patch._displayColumnPickerMenu = { data: [] };
    context.ztoolkit.Dialog = class {
      window = { document: { querySelector: () => input }, Event: dom.document.defaultView.Event };
      setDialogData(data) { dialogData = data; return this; } addButton() { return this; } open() {}
      addCell(_row, _column, cell) { if (cell.tag === 'button') reset = cell.listeners[0].listener; return this; }
    };
    delete tree.patchSetting;
    tree.patchSetting('rating', [{ prefKey: 'ratingColumn.selectedStar', name: 'Star', type: 'input' }]);
    tree.watchColumnHeaders(dom.document); dom.host.fire('mousedown', { target: { closest: () => head } });
    context.addon.data.patch._displayColumnPickerMenu.data[0](); await fixture.runScheduled();
    popup.children[0].fire('command'); await Promise.resolve();
    reset();
    assert.equal(input.value, '⭐');
    assert.equal(prefs['ratingColumn.selectedStar'], 'X', 'The preference changed before the dialog closed');
    // The dialog reads its controls back when it closes.
    dialogData['ratingColumn.selectedStar'] = input.value; dialogData._lastButtonId = button; dialogData.unloadCallback();
    assert.equal(prefs['ratingColumn.selectedStar'], button === 'set' ? '⭐' : 'X');
    assert.equal(refreshes.length, button === 'set' ? 1 : 0);
  }
});

test('odd journal field settings and failing rows do not stop Zotero drawing the info pane', async () => {
  for (const failing of [false, true]) {
    const inserted: string[] = [];
    const label = { getAttribute: () => 'publicationTitle', parentNode: { nextElementSibling: 'next row' } };
    const itemBox = { isConnected: true, item: new Item(1), rendered: 0, render() { this.rendered++; return 'done'; },
      querySelector: selector => { const [, name] = /fieldname=(.*)\]$/.exec(selector)!; if (!/^('.*'|\w+)$/.test(name)) throw new SyntaxError(`${selector} is not a valid selector`); return name.includes('publicationTitle') ? label : null; },
      querySelectorAll: () => [label] };
    const fixture = await host({ 'publicationColumn.fields': 'conference name, publicationTitle, ', 'publicationTagsColumn.sortBy': 'sci' });
    const { context, tree } = fixture;
    tree.attachInfoBox(itemBox);
    context.addon.api.renderCell = () => { if (failing) throw new Error('Broken cell'); return { children: [1], style: {}, innerText: '' }; };
    context.ztoolkit.UI.insertElementBefore = (_options, target) => { inserted.push(target); return { querySelector: () => null }; };
    tree.localStorage = { lock: { promise: Promise.resolve() } };
    delete tree.patchItemBox;
    await tree.publicationTags();
    await new Promise(setImmediate);
    inserted.length = 0;
    assert.equal(itemBox.render(), 'done');
    assert.equal(itemBox.rendered, 1);
    assert.deepEqual(inserted, failing ? [] : ['next row']);
  }
});

const allNodes = node => [node, ...node.children.flatMap(allNodes)];
test('cells belong to the window that draws them and follow the selection of their own list', async () => {
  const fixture = await host({ 'ratingColumn.storage': 'extra' });
  const { tree, draw } = fixture;
  for (const key of ['rating', 'status', 'remark', 'textTags']) await tree[key]();
  fixture.colors.set(1, new Map([['/Reading', { color: '#ff0000' }]]));
  const background = domFixture().document; Object.assign(background.defaultView, { screenX: 500, screenY: 300 });
  const paper = new Item(1, { extra: 'remark: kept', tags: [{ tag: '/Reading' }, { tag: '#topic' }] });
  for (const key of ['rating', 'status', 'remark', 'textTags'])
    for (const node of allNodes(draw(key, paper, { document: background }))) assert.equal(node.ownerDocument, background, key);
  assert.equal(draw('rating', paper, { document: background }).querySelectorAll('.star').length, 5);
  assert.equal(draw('rating', paper, { document: background, selected: false }).querySelectorAll('.star').length, 0);
  assert.deepEqual({ ...(await statusMenu(fixture, paper, { document: background })).shownAt }, { x: 505, y: 306 });
});

/** A window with one items list, whose info pane shows the item type of an item. */
function mainWindow(dom, item: Item) {
  const infoBox = Object.assign(new dom.Element('info-box'), { item, isConnected: true, render() {} });
  const field = dom.document.createElement('div'), row = dom.document.createElement('div');
  row.className = 'meta-row'; field.setAttribute('fieldname', 'itemType'); row.append(field); infoBox.append(row);
  const labels = () => infoBox.children.map(child => child.children[0]);
  infoBox.querySelectorAll = selector => { const name = /fieldname='(.*)'/.exec(selector)?.[1]; return labels().filter(label => !name || label.getAttribute('fieldname') === name); };
  const itemsView = { domEl: { closest: () => ({ querySelector: () => infoBox }) } };
  const owner = { document: dom.document, require: () => ({ prototype: { _renderCell() {}, _resetColumns() {} } }) };
  return { dom, itemsView, owner, infoBox, rows: () => labels().map(label => label.getAttribute('fieldname')) };
}

test('every library view shows the added rows in its own info pane until it closes', async () => {
  const { tree, context } = await host();
  const drawn: Array<[number, unknown]> = [];
  context.addon.api.renderCell = (item, _key, doc) => { drawn.push([item.id, doc]); return Object.assign(doc.createElement('span'), { innerText: 'value' }); };
  delete tree.patchItemBox;
  const first = mainWindow(domFixture(), new Item(1)), second = mainWindow(domFixture(), new Item(2));
  const closeFirst = tree.attachView(first.itemsView, first.owner);
  const { render } = first.infoBox;
  await tree.rating(); await tree.remark();
  assert.notEqual(first.infoBox.render, render);
  const closeSecond = tree.attachView(second.itemsView, second.owner);
  const added = first.rows().filter(name => name !== 'itemType');
  assert.deepEqual([...added].sort(), ['rating', 'remark']); assert.deepEqual(second.rows(), first.rows());
  assert.deepEqual(drawn, [[1, first.dom.document], [1, first.dom.document], [2, second.dom.document], [2, second.dom.document]]);
  closeFirst();
  // Both columns wrapped the render function of the pane.
  assert.equal(first.infoBox.render, render);
  assert.deepEqual([first.rows(), second.rows()], [['itemType'], [...added, 'itemType']]);
  closeSecond();
  assert.deepEqual(second.rows(), ['itemType']);
});

test('column settings open for the header pressed in any window, also after another window closes', async () => {
  const { tree, context, runScheduled } = await host();
  context.addon.data.patch._displayColumnPickerMenu = { data: [] };
  delete tree.patchSetting;
  tree.patchSetting('rating', [{ prefKey: 'ratingColumn.selectedStar', name: 'Star', type: 'input' }]);
  const windows = [mainWindow(domFixture(), new Item(1)), mainWindow(domFixture(), new Item(2))].map(win => {
    const { document } = win.dom, picker = document.createElement('menupopup'), header = document.createElement('div');
    header.className = 'cell rating'; document.querySelectorAll = () => [picker];
    return { ...win, picker, close: tree.attachView(win.itemsView, win.owner), press: target => win.dom.host.fire('mousedown', { target: { closest: () => target } }), header };
  });
  const [first, second] = windows;
  const entries = async () => { context.addon.data.patch._displayColumnPickerMenu.data[0](); await runScheduled(); return windows.map(({ picker }) => picker.children.length); };
  second.press(second.header);
  assert.deepEqual(await entries(), [0, 1]);
  first.press(first.header); first.close();
  assert.deepEqual(await entries(), [0, 1], 'A closed window still offered the settings of its column');
  second.press(second.header);
  assert.deepEqual(await entries(), [0, 2]);
});

test('a new tag color refreshes the lists of every window and library tab', async () => {
  const { tree, context, runScheduled } = await host();
  const refreshed: string[] = [], view = (name: string) => ({ refreshAndMaintainSelection: async () => { refreshed.push(name); } });
  context.Zotero.getMainWindows = () => [{ ZoteroPane: { libraryViews: [{ loaded: true, itemsView: view('tab 1') }, { loaded: true, itemsView: view('tab 2') }] } }, { ZoteroPane: { itemsView: view('window 2') } }];
  await tree.tags();
  await context.Zotero.Tags.setColor(1, 'topic', '#ffffff', 0); await runScheduled();
  assert.deepEqual(refreshed, ['tab 1', 'tab 2', 'window 2']);
});

test('journal ratings found by an automatic lookup appear in every row waiting for them', async () => {
  const ranks = new Map<string, object>(), redrawn: Array<[string, number]> = [], lookups: string[] = [];
  let answer: object | undefined;
  const fixture = await host({ 'publicationTagsColumn.sortBy': 'sci', 'publicationColumn.fields': 'publicationTitle' }, {
    getPublicationTitle: item => item.journal, spGetJournalRanks: (_storage, title) => ranks.get(title), spGetAutomaticJournalRanks: (_storage, title) => ranks.get(title),
    updatePublicationTags: async (_storage, title) => { lookups.push(title); if (answer) ranks.set(title, answer); } });
  const { tree, context, columns, scheduled, runScheduled } = fixture;
  const view = (name: string) => ({ invalidateRowCache() {}, getRowIndexByID: id => id, tree: { invalidateRow: row => redrawn.push([name, row]) } });
  context.Zotero.getMainWindows = () => ['first', 'second'].map(name => ({ ZoteroPane: { itemsView: view(name) } }));
  tree.publicationUpdateGate = new context.KeyedTaskGate(); tree.localStorage = { lock: { promise: Promise.resolve() } };
  await tree.publicationTags(); await tree.IF();
  const read = (key: string, id: number, journal: string) => columns.get(key).dataProvider(Object.assign(new Item(id), { journal }), key);
  read('publicationTags', 1, 'Sleep'); read('IF', 1, 'Sleep'); read('IF', 2, 'Sleep'); read('IF', 3, 'Nature');
  assert.equal(scheduled.length, 2);
  await runScheduled();
  assert.deepEqual(redrawn, [], 'A lookup without a result redrew its rows');
  answer = { sci: 'Q1' };
  read('publicationTags', 4, 'Sleep'); await runScheduled();
  assert.deepEqual(lookups, ['Sleep', 'Nature', 'Sleep']);
  assert.deepEqual(redrawn.sort(), ['first', 'second'].flatMap(name => [1, 2, 4].map(id => [name, id])));
});

test('the tag wrappers pass every argument on, so removing automatic tags keeps manual ones', async () => {
  const calls: unknown[][] = [];
  const fixture = await host();
  const tags = fixture.context.Zotero.Tags;
  tags.setColor = async (...args) => { calls.push(args); return 'stored'; };
  tags.removeFromLibrary = async (...args) => { calls.push(args); return 'removed'; };
  await fixture.tree.tags();
  const progress = () => {};
  assert.equal(await tags.removeFromLibrary(1, [2, 3], progress, 1), 'removed');
  assert.equal(await tags.setColor(1, 'topic', '#ffffff', 0), 'stored');
  assert.deepEqual(calls, [[1, [2, 3], progress, 1], [1, 'topic', '#ffffff', 0]]);
  assert.equal(fixture.scheduled.length, 2);
});
