import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { script } from './source.mts';
import { domFixture } from './dom-fixture.ts';
import { replaceOwnedProperty } from '../src/upstream/utils/ownedResource.ts';

const promptFile = new URL('../src/upstream/features/workspace/prompt.ts', import.meta.url);

test('search results show item fields as text and italicize only the publication', async () => {
  const dom = domFixture();
  const created: Array<InstanceType<typeof dom.Element>> = [];
  const ctx: vm.Context = { document: dom.document, ztoolkit: { UI: { createElement: (_doc, tag, options) => {
    const element = Object.assign(new dom.Element(tag), options?.properties); created.push(element); return element;
  } } } };
  vm.runInNewContext(await script(promptFile, 'appendItemDescription'), ctx);
  const fields = { date: '2024-01-01', publicationTitle: '<img src=x onerror=alert(1)>', volume: '3', issue: '2', pages: '1-9' };
  const item = { firstCreator: 'Lovelace', getField: name => fields[name] || '' };
  const span: { parts: unknown[]; append(...parts: unknown[]): void } = { parts: [], append(...parts) { this.parts.push(...parts); } };
  ctx.appendItemDescription(span, item);
  assert.equal(created.length, 1);
  assert.equal(created[0].tagName, 'i');
  assert.equal(created[0].textContent, '<img src=x onerror=alert(1)>');
  assert.deepEqual(span.parts, ['Lovelace (2024), ', created[0], ', 3(2), 1-9.']);
});

/** One window of the host with its panes, and the toolkit's palette bound to the first window. */
async function palettes(Zotero: object, extra: object = {}) {
  const windows = [0, 1].map(() => {
    const dom = domFixture(), { matches } = dom.Element.prototype;
    dom.Element.prototype.matches = function (selector) { return selector.startsWith('#') ? this['id'] === selector.slice(1) : matches.call(this, selector); };
    const alerts: string[] = [];
    return { dom, alerts, window: { document: dom.document, setTimeout, clearTimeout, requestAnimationFrame: assert.fail, cancelAnimationFrame() {},
      alert: message => alerts.push(message), Zotero_Tabs: { selectedID: 'zotero-pane' }, ZoteroPane: {} as Record<string, unknown> } };
  });
  class Prompt {
    commands: any[] = []; removed = false; tips: string[] = []; container: any; listed?: string[];
    inputNode = { value: '' }; promptNode: any; ui = { unregisterAll: () => { this.removed = true; } };
    get document() { return windows[0].window.document; }
    constructor() { this.promptNode = { ownerDocument: this.document, style: {}, isConnected: true }; }
    showCommands(commands) { this.listed = Array.from(commands, ({ id }) => id); } async showSuggestions() {} exit() {}
    /** The commands shown on Shift + P: the toolkit updates the list only if there is one already. */
    open() { if (this.listed) this.showCommands(this.commands); return this.listed ?? []; }
    showTip(text) { this.tips.push(text); return { style: {}, appendChild() {} }; }
    createCommandsContainer() { return this.container = this.document.createElement('div'); }
  }
  const shared = new Prompt();
  const createElement = (document, tag, options: any = {}) => {
    const element = document.createElement(tag); let value = '';
    Object.defineProperty(element, 'value', { get: () => value, set: entered => { value = String(entered); } });
    for (const [key, property] of Object.entries({ ...options.properties, id: options.id })) if (property !== undefined) element[key] = property;
    for (const { type, listener } of options.listeners ?? []) element.addEventListener(type, listener);
    element.append(...(options.children ?? []).map(child => createElement(document, child.tag, child)));
    return element;
  };
  const ctx: vm.Context = { Prompt, config: { addonRef: 'test' }, getString: key => key, getErrorMessage: error => error.message, getPref: () => true, isEnabel: () => true,
    replaceOwnedProperty, getColoredTags: item => item.getTags().flatMap(tag => {
      const color = ctx.Zotero.Tags.getColor(item.libraryID, tag.tag); return color ? [{ ...tag, ...color }] : [];
    }),
    ztoolkit: { log() {}, UI: { createElement }, Prompt: { prompt: shared,
      register: list => { shared.commands = [...shared.commands, ...list]; },
      unregister: id => { shared.commands = shared.commands.filter(command => command.id !== id); } } },
    Zotero: { Reader: { getByTabID: () => undefined }, ...Zotero }, ...extra };
  vm.runInNewContext(await script(promptFile), ctx);
  const find = (prompt, id: string) => prompt.commands.find(command => command.id === `test-prompt-${id}`);
  return { ctx, windows, shared, find };
}

test('a search result lets its owning pane select or open the correct library tab', async () => {
  const selected: number[] = [];
  const f = await palettes({ Search: class { addCondition() {} async search() { return [9]; } },
    Items: { getAsync: async () => ({ isRegularItem: () => true }), get: id => ({ id, getField: () => '' }) } });
  f.windows[0].window.ZoteroPane.selectItem = id => selected.push(id);
  const { shared } = f; shared.promptNode.ownerDocument.defaultView = f.windows[0].window;
  const stop = await f.ctx.registerAllCommands(f.windows[0].window);
  shared.inputNode.value = 'example';
  await f.find(shared, 'search').callback(shared);
  shared.container.children[0].fire('click');
  assert.deepEqual(selected, [9]);
  stop();
});

test('every main window has a palette with all commands, and keeps it when another window closes', async () => {
  const f = await palettes({});
  f.ctx.ztoolkit.Prompt.register([{ id: 'translate', name: 'Translate' }]);
  const created: any[] = [];
  const { Prompt } = f.ctx;
  f.ctx.Prompt = class extends Prompt { constructor() { super(); created.push(this); } };
  const stopFirst = await f.ctx.registerAllCommands(f.windows[0].window), stopSecond = await f.ctx.registerAllCommands(f.windows[1].window);
  assert.equal(created.length, 1, 'The window of the shared palette needs no other');
  const [second] = created, ids = (prompt: { commands: Iterable<{ id: string }> }) => Array.from(prompt.commands, command => command.id).sort();
  assert.equal(second.promptNode.ownerDocument, f.windows[1].window.document);
  assert.deepEqual(ids(second), ids(f.shared)); assert.deepEqual(second.open().sort(), ids(second));
  assert.notEqual(f.find(second, 'tags'), f.find(f.shared, 'tags'));
  f.windows[1].window.ZoteroPane.getSelectedItems = () => [{}, {}];
  assert.equal(f.find(second, 'prefs-export').when(), true);
  stopFirst(); f.windows[0].window.document = null;
  assert.deepEqual(ids(f.shared), ['translate']);
  assert.ok(ids(second).includes('test-prompt-tags') && ids(second).includes('translate'));
  stopSecond();
  assert.equal(second.removed, true); assert.deepEqual(ids(second), []);
});

test('without the other commands every window still gets a palette for full-text translation', async () => {
  const f = await palettes({}, { isEnabel: key => key !== 'commands' }); const created: any[] = [];
  const { Prompt } = f.ctx; f.ctx.Prompt = class extends Prompt { constructor() { super(); created.push(this); } };
  f.ctx.ztoolkit.Prompt.register([{ id: 'translate', name: 'Translate' }]);
  const [stopFirst, stopSecond] = await Promise.all(f.windows.map(({ window }) => f.ctx.registerAllCommands(window)));
  assert.deepEqual(Array.from(f.shared.commands, command => command.id), ['translate']); assert.deepEqual(created[0].open(), ['translate']);
  stopFirst(); assert.deepEqual(created[0].commands.length, 1);
  stopSecond(); assert.equal(created[0].removed, true);
});

test('text that only looks like a search condition is reported as not found', async () => {
  const conditions: string[][] = [], known = { title: ['is', 'contains'], tag: ['is'], note: ['contains'] };
  let ids: number[] = [], failure: Error | undefined;
  const f = await palettes({
    Search: class { list: string[][] = [];
      addCondition(...condition) { this.list.push(condition); if (condition[0] !== 'joinMode') conditions.push(condition); }
      async search() { if (this.list[0][0] === 'joinMode') { if (failure) throw failure; return ids; } return []; } },
    SearchConditions: { parseCondition: text => text.split('/'), get: name => Object.hasOwn(known, name) ? { name, operators: known[name] } : {}[name],
      hasOperator: (name, operator) => { const key = name.split('/')[0]; if (!Object.hasOwn(known, key)) throw new Error(`Invalid condition '${key}'`); return known[key].includes(operator); } },
    Items: { getAsync: async id => ({ id, isRegularItem: () => true }), get: id => ({ id, getField: () => '' }) }
  });
  const { shared } = f; const stop = await f.ctx.registerAllCommands(f.windows[0].window);
  const search = async (text: string) => {
    conditions.length = 0; shared.tips.length = 0; shared.container = undefined; shared.inputNode.value = text;
    await f.find(shared, 'search').callback(shared); return conditions.slice(2);
  };
  for (const text of ['what is philosophy', 'tag contains foo', 'constructor is foo', 'tag true foo && what is love']) {
    assert.deepEqual(await search(text), [], text);
    assert.deepEqual(shared.tips, ['ui-searching', 'ui-not-found'], text);
  }
  ids = [3];
  assert.deepEqual(await search('title contains mine && what is love'), [['title', 'contains', 'mine']]);
  assert.deepEqual(await search('note/regexp contains a.b'), [['note/regexp', 'contains', 'a.b']]);
  assert.equal(shared.container.children.length, 1);
  failure = new Error('Broken database');
  await search('title is mine');
  assert.deepEqual(shared.tips, ['ui-searching', 'Broken database']);
  stop();
});

/** Zotero's tag API for one library: positions count from 0 and a tag is taken out before it is put back. */
function tagLibrary(libraryID: number, names: string[], colors: Array<[string, string]>) {
  const tags = names.map(tag => ({ tag }));
  const own = id => assert.equal(id, libraryID);
  return { tags, colors, api: {
    getColor(id, name) { own(id); const position = colors.findIndex(([tag]) => tag === name); return position >= 0 && { color: colors[position][1], position }; },
    async setColor(id, name, color, position?) {
      own(id); const current = colors.findIndex(([tag]) => tag === name);
      if (current >= 0) { position ??= current; colors.splice(current, 1); }
      assert.ok(position === undefined || Number.isInteger(position));
      colors.splice(position ?? colors.length, 0, [name, color]);
    },
    async rename(id, from, to) {
      own(id); const index = tags.findIndex(({ tag }) => tag === from);
      if (index < 0) throw new Error(`Tag '${from}' not found`);
      if (to === 'locked') throw new Error('Library is locked');
      tags.splice(index, 1); if (!tags.some(({ tag }) => tag === to)) tags.push({ tag: to });
      const color = colors.find(([tag]) => tag === from); if (color) color[0] = to;
    }
  } };
}
async function tagEditor(editable: boolean) {
  const library = tagLibrary(5, ['first', 'second', 'plain'], [['first', '#ff0000'], ['second', '#00ff00']]);
  const f = await palettes({ Tags: library.api, Libraries: { get: id => { assert.equal(id, 5); return { editable }; } } });
  f.windows[0].window.ZoteroPane.getSelectedItems = () => [{ libraryID: 5, getTags: () => library.tags.map(tag => ({ ...tag })) }];
  await f.ctx.registerAllCommands(f.windows[0].window);
  f.find(f.shared, 'tags').callback(f.shared);
  const row = (index: number) => f.shared.container.children[index];
  const field = (index: number, id: string) => row(index).querySelector('#' + id);
  const values = () => f.shared.container.children.map((_row, index) => ['name', 'color', 'position'].map(id => field(index, id).value));
  const enter = async (index: number, id: string, value: string) => {
    const input = field(index, id); input.value = value; input.fire('change', { target: input });
    for (let i = 0; i < 20; i++) await Promise.resolve();
  };
  return { library, field, values, enter, alerts: f.windows[0].alerts };
}

test('the tag editor changes the library of the item, keeps positions and shows what was saved', async () => {
  const { library, values, enter, alerts } = await tagEditor(true);
  assert.deepEqual(values(), [['first', '#ff0000', '1'], ['second', '#00ff00', '2'], ['plain', '', '']]);
  await enter(0, 'color', '#0000ff');
  assert.deepEqual(library.colors, [['first', '#0000ff'], ['second', '#00ff00']]);
  await enter(1, 'position', '1');
  assert.deepEqual(values(), [['first', '#0000ff', '2'], ['second', '#00ff00', '1'], ['plain', '', '']]);
  await enter(0, 'name', ' renamed '); await enter(0, 'name', 'again');
  assert.deepEqual(library.colors, [['second', '#00ff00'], ['again', '#0000ff']]);
  for (const [id, value] of [['name', '  '], ['color', 'red'], ['color', '#zzzzzz'], ['position', '-1'], ['position', 'x']]) {
    await enter(0, id, value);
    assert.deepEqual(values()[0], ['again', '#0000ff', '2'], `${id} ${value}`);
  }
  await enter(2, 'position', '1'); assert.deepEqual(values()[2], ['plain', '', '1'], 'waits for the color');
  await enter(2, 'color', '#123');
  assert.deepEqual(values().map(([name, , position]) => name + position), ['again3', 'second2', 'plain1']);
  assert.deepEqual(alerts, []);
  await enter(0, 'name', 'locked');
  assert.deepEqual(alerts, ['Library is locked']); assert.equal(values()[0][0], 'again');
  await enter(0, 'name', 'second');
  assert.deepEqual(values().map(([name]) => name), ['second', 'plain'], 'a merged tag leaves one row');
});

test('a color without a position goes last, and tags of a read-only library cannot be edited', async () => {
  const { values, enter } = await tagEditor(true);
  await enter(2, 'color', '#123456');
  assert.deepEqual(values()[2], ['plain', '#123456', '3']);
  const { field } = await tagEditor(false);
  for (const id of ['name', 'color', 'position']) assert.equal(field(0, id).disabled, true);
});

test('exported CSV fields survive quotes, line breaks and backslashes', async () => {
  let saved = '';
  const fields = { title: 'A "quoted" title, C:\\data', abstractNote: 'one\ntwo', year: undefined };
  const f = await palettes({ getString: key => key, ItemTreeManager: { _columnManager: { _optionsCache: { custom: { dataProvider: () => 'x "y"' },
    // A column of the plugin draws its cell in the given document from the item of the row.
    drawn: { dataProvider: () => '1', renderCell: (_index, data, column, _isFirstColumn, doc) => { const span = doc.createElement('span');
      for (const text of [column.item.key, data, '']) span.append(Object.assign(doc.createElement('i'), { textContent: text })); return span; } } } } },
    File: { putContentsAsync: async (_path, text) => { saved = text; } } });
  const { window } = f.windows[0], headers = { title: 'Title "main"', abstractNote: 'Abstract', year: 'Year', custom: 'Custom', drawn: 'Drawn' };
  window.document.querySelector = selector => ({ textContent: headers[selector.slice(1)] });
  const item = { key: 'KEY1', itemType: 'book', isAttachment: () => false, isNote: () => false, getField: key => fields[key] };
  Object.assign(window.ZoteroPane, { getSelectedItems: () => [item, item],
    itemsView: { tree: { _columns: { _columns: Object.keys(headers).map(dataKey => ({ dataKey, hidden: false, className: `cell ${dataKey}`, pluginID: ['custom', 'drawn'].includes(dataKey) && 'test' })) } } } });
  Object.assign(window, { FilePicker: class { returnOK = 0; file = 'out.csv'; init() {} appendFilters() {} async show() { return 0; } } });
  await f.ctx.registerAllCommands(window);
  await f.find(f.shared, 'prefs-export').callback(f.shared);
  const row = '"KEY1","book","A ""quoted"" title, C:\\data","one\ntwo","","x ""y""","KEY1; 1"\n';
  assert.equal(saved, '\uFEFF"Key","prompt-item-type","Title ""main""","Abstract","Year","Custom","Drawn"\n' + row + row);
});
