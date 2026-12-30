import { testGetString } from './localization.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { DatabaseSync } from 'node:sqlite';
import { script } from './source.mts';
import { pageFixture, type RenderedProps } from './page-fixture.ts';

const source = (file: string) => new URL('../src/' + file, import.meta.url);
const tagsFile = source('upstream/features/tags/tags.ts');
async function loadWindow(extra: Record<string, unknown> = {}) {
  const ctx: vm.Context = { window: { setTimeout() {}, clearTimeout() {} }, addon: { api: {} }, getString: testGetString,
    ztoolkit: { log: assert.fail }, getElements: () => [], ...extra };
  vm.runInNewContext(await script(source('core/tags.ts')), ctx);
  vm.runInNewContext(await script(tagsFile), ctx);
  return ctx;
}
/** The module for tests without a window to draw the panel in. */
async function load(extra: Record<string, unknown> = {}) {
  const ctx = await loadWindow(extra);
  ctx.Tags.prototype.prepare = () => {};
  return ctx;
}
// Values built inside the module's context, as plain values of this one for deepEqual.
const plain = <T>(value: T): T => structuredClone(value);
// Counts every RegExp the module compiles; regex literals are not counted.
function countingRegExp() {
  const counter = { compiled: 0, RegExp: class extends RegExp {
    constructor(pattern: string, flags?: string) { counter.compiled++; super(pattern, flags); }
  } };
  return counter;
}

// Library 1 unless noted. Notes, attachments and annotations are child items when they have a parent;
// collection 22 is a subcollection of 20, collection 21 is in the trash.
type Fixture = { id: number; library?: number; type: 'regular' | 'note' | 'attachment' | 'annotation'; parent?: number;
  collections?: number[]; deleted?: boolean; attachmentNote?: boolean; tags: string[] };
const fixture: Fixture[] = [
  { id: 1, type: 'regular', collections: [20], tags: ['#A/B', 'plain'] },
  { id: 2, type: 'regular', tags: ['#A/C'] },
  { id: 3, type: 'note', parent: 1, collections: [23], tags: ['#A/B', '#Note'] },
  { id: 4, type: 'attachment', parent: 1, attachmentNote: true, tags: ['#PDF'] },
  { id: 5, type: 'annotation', parent: 4, tags: ['#A/B', '#Highlight'] },
  { id: 6, type: 'attachment', parent: 3, tags: ['#Image'] },
  { id: 7, type: 'note', parent: 1, deleted: true, tags: ['#A/B', '#Trashed'] },
  { id: 8, type: 'regular', collections: [20], deleted: true, tags: ['#A/D', '#Trashed'] },
  { id: 9, type: 'note', parent: 8, tags: ['#A/D'] },
  { id: 10, type: 'regular', collections: [21], tags: ['#A/E'] },
  { id: 11, type: 'note', collections: [20], tags: ['#Standalone'] },
  { id: 12, type: 'attachment', tags: ['#A/C'] },
  { id: 13, type: 'annotation', parent: 12, tags: ['#A/C'] },
  { id: 14, type: 'regular', collections: [22], tags: ['#Sub'] },
  { id: 30, library: 2, type: 'regular', collections: [40], tags: ['#A/B', '#Other'] },
  { id: 31, library: 2, type: 'note', parent: 30, deleted: true, tags: ['#A/B'] }
];

// The tables and columns the tag counts read, with the keys and indexes Zotero 10's userdata.sql gives them.
function database(contents = fixture) {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE items (itemID INTEGER PRIMARY KEY, libraryID INT NOT NULL);
    CREATE TABLE itemNotes (itemID INTEGER PRIMARY KEY, parentItemID INT);
    CREATE INDEX itemNotes_parentItemID ON itemNotes(parentItemID);
    CREATE TABLE itemAttachments (itemID INTEGER PRIMARY KEY, parentItemID INT);
    CREATE INDEX itemAttachments_parentItemID ON itemAttachments(parentItemID);
    CREATE TABLE itemAnnotations (itemID INTEGER PRIMARY KEY, parentItemID INT NOT NULL);
    CREATE INDEX itemAnnotations_parentItemID ON itemAnnotations(parentItemID);
    CREATE TABLE tags (tagID INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE);
    CREATE TABLE itemTags (itemID INT NOT NULL, tagID INT NOT NULL, type INT NOT NULL, PRIMARY KEY (itemID, tagID));
    CREATE INDEX itemTags_tagID ON itemTags(tagID);
    CREATE TABLE collectionItems (collectionID INT NOT NULL, itemID INT NOT NULL, PRIMARY KEY (collectionID, itemID));
    CREATE INDEX collectionItems_itemID ON collectionItems(itemID);
    CREATE TABLE deletedItems (itemID INTEGER PRIMARY KEY);
    CREATE TABLE deletedCollections (collectionID INTEGER PRIMARY KEY);
  `);
  const run = (sql: string, ...values: Array<number | string | null>) => db.prepare(sql).run(...values);
  const tagIDs = new Map<string, number>();
  for (const item of contents) {
    run('INSERT INTO items VALUES (?, ?)', item.id, item.library ?? 1);
    // Zotero stores an attachment's own note in itemNotes with no parent (Item.prototype._saveData)
    if (item.type === 'note' || item.attachmentNote) run('INSERT INTO itemNotes VALUES (?, ?)', item.id, item.type === 'note' ? item.parent ?? null : null);
    if (item.type === 'attachment') run('INSERT INTO itemAttachments VALUES (?, ?)', item.id, item.parent ?? null);
    if (item.type === 'annotation') run('INSERT INTO itemAnnotations VALUES (?, ?)', item.id, item.parent!);
    if (item.deleted) run('INSERT INTO deletedItems VALUES (?)', item.id);
    for (const collectionID of item.collections ?? []) run('INSERT INTO collectionItems VALUES (?, ?)', collectionID, item.id);
    item.tags.forEach((tag, index) => {
      if (!tagIDs.has(tag)) run('INSERT INTO tags VALUES (?, ?)', tagIDs.set(tag, tagIDs.size + 1).get(tag)!, tag);
      run('INSERT INTO itemTags VALUES (?, ?, ?)', item.id, tagIDs.get(tag)!, index % 2);
    });
  }
  run('INSERT INTO deletedCollections VALUES (21)');
  return db;
}
// The typed getters of a mozIStorageRow.
const storageRow = (row: Record<string, unknown>) => {
  const values = Object.values(row);
  return { getUTF8String: (index: number) => String(values[index]), getInt64: (index: number) => Number(values[index]) };
};
// Zotero.DB as Zotero 10's db.js behaves: onRow gets each storage row, and without onRow only
// statements that start with SELECT or PRAGMA return their rows.
function zoteroDB(db: DatabaseSync, queries: string[] = []) {
  return {
    queryAsync: async (sql: string, params: number[], options: { onRow?: (row: ReturnType<typeof storageRow>) => void } = {}) => {
      queries.push(sql);
      const rows = db.prepare(sql).all(...params);
      if (options.onRow) {
        for (const row of rows) options.onRow(storageRow(row));
        return undefined;
      }
      return /^[^a-z]*(select|pragma)\b/i.test(sql) ? rows : undefined;
    }
  };
}

// The tags of Zotero.Items.getAll(libraryID), which leaves out trashed items, narrowed to items whose
// item.topLevelItem.inCollection() holds for one of the collections; each with the ids of its items.
function scannedTags(libraryID: number, collectionIDs?: number[]) {
  const byID = new Map(fixture.map(item => [item.id, item]));
  const topLevelItem = (item: Fixture) => { while (item.parent) item = byID.get(item.parent)!; return item; };
  let items = fixture.filter(item => (item.library ?? 1) === libraryID && !item.deleted);
  if (collectionIDs) items = items.filter(item => topLevelItem(item).collections?.some(id => collectionIDs.includes(id)));
  const tags = new Map<string, number[]>();
  for (const item of items) for (const tag of item.tags) tags.set(tag, [...tags.get(tag) ?? [], item.id]);
  return sorted([...tags]);
}
const sorted = (tags: Array<[string, number[]]>) => tags.map(([tag, ids]): [string, number[]] => [tag, [...ids].sort((a, b) => a - b)])
  .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
// Plain copies of a nested tag tree, keeping the names and numbers the pane shows.
function numbers(nested: Record<string, { number: number; children: object }>) {
  return Object.fromEntries(Object.entries(nested).map(([name, node]) => [name, [node.number, numbers(node.children as typeof nested)]]));
}

test('tag items cover child notes, attachments and annotations and leave out the trash', async () => {
  const db = database(), queries = [];
  const ctx = await load();
  const zotero = { DB: zoteroDB(db, queries) };
  const read = async (libraryID: number, collectionIDs?: number[]) => sorted(plain(await ctx.getTagItems(libraryID, collectionIDs, zotero)));
  assert.deepEqual(await read(1), [
    ['#A/B', [1, 3, 5]], ['#A/C', [2, 12, 13]], ['#A/D', [9]], ['#A/E', [10]], ['#Highlight', [5]], ['#Image', [6]], ['#Note', [3]],
    ['#PDF', [4]], ['#Standalone', [11]], ['#Sub', [14]], ['plain', [1]]
  ]);
  // Item 14 sits in subcollection 22 only: inCollection() checks direct membership.
  assert.deepEqual(await read(1, [20]), [
    ['#A/B', [1, 3, 5]], ['#A/D', [9]], ['#Highlight', [5]], ['#Image', [6]], ['#Note', [3]], ['#PDF', [4]], ['#Standalone', [11]], ['plain', [1]]
  ]);
  // A child item filed in a collection by itself does not bring its top-level item's tags along.
  assert.deepEqual(await read(1, [23]), []);
  const scopes: Array<[number, number[]?]> = [[1], [2], [1, [20]], [1, [21]], [1, [22]], [1, [23]], [2, [40]], [1, [20, 22]], [1, [22, 21, 20]]];
  for (const [libraryID, collectionIDs] of scopes) {
    assert.deepEqual(await read(libraryID, collectionIDs), scannedTags(libraryID, collectionIDs), `${libraryID}/${collectionIDs}`);
  }
  // Statement text depends only on the number of collections so Zotero.DB can reuse its cached statements.
  assert.equal(new Set(queries).size, 4);
});

/** Collection tree rows as Zotero hands them to the items list. */
const libraryRow = (libraryID: number) => ({ id: 'L' + libraryID, ref: { libraryID }, isCollection: () => false, isDuplicates: () => false });
const collectionRow = (id: number, descendents: number[] = [], libraryID = 1) => ({ id: 'C' + id, isCollection: () => true, isDuplicates: () => false, ref: { id, libraryID,
  getDescendents: (nested: boolean, type: string, includeDeleted: boolean) => { assert.deepEqual([nested, type, includeDeleted], [false, 'collection', false]); return descendents.map(id => ({ id })); } } });

test('the pane lists the tags of everything the items list shows', async () => {
  const db = database(), prefs = { 'tagSelector.displayAllTags': false, recursiveCollections: false };
  const itemsView = { collectionTreeRows: [] as object[] };
  const ctx = await load({ getPref: () => '/^#(?:.+/)*(.+)/', ZoteroPane: { itemsView },
    Zotero: { DB: zoteroDB(db), Prefs: { get: key => prefs[key] }, Libraries: { userLibraryID: 1 } } });
  const tags = new ctx.Tags();
  // Tags the text-tag pattern rejects ("plain") stay out of the pane.
  const visible = (libraryID: number, collectionIDs?: number[]) => scannedTags(libraryID, collectionIDs).filter(([tag]) => tag.startsWith('#'));
  const shown = async (...rows: object[]) => { itemsView.collectionTreeRows = rows; return sorted(plain(await tags.getPlainTags())); };
  assert.deepEqual(await shown(collectionRow(20, [22])), visible(1, [20]));
  prefs.recursiveCollections = true;
  assert.deepEqual(await shown(collectionRow(20, [22])), visible(1, [20, 22]));
  assert.deepEqual(await shown(collectionRow(20), collectionRow(22)), visible(1, [20, 22]));
  assert.deepEqual(await shown(collectionRow(20), libraryRow(1)), visible(1));
  assert.deepEqual(await shown(libraryRow(1), collectionRow(20)), visible(1));
  // Selecting collections of two libraries in Zotero 11 puts the items of both under a shared tag.
  const both = new Map(await shown(collectionRow(20), collectionRow(40, [], 2)));
  assert.deepEqual(both.get('#A/B'), [1, 3, 5, 30]); assert.deepEqual(both.get('#Other'), [30]);
  assert.deepEqual([...both.keys()], [...both.keys()].sort());
  prefs['tagSelector.displayAllTags'] = true;
  assert.deepEqual(await shown(collectionRow(20)), visible(1));
  // The row for all feeds has no library of its own.
  assert.deepEqual(await shown({ id: 'F1', ref: {}, isCollection: () => false }), visible(1));
  // The add tags window lists the library of the items it tags, whatever is selected behind it.
  const popup = new ctx.Tags('AddTags-zotero-tag-selector', () => {}, undefined, 2);
  assert.deepEqual(sorted(plain(await popup.getPlainTags())), visible(2));
});

test('a level counts each item below it once', async () => {
  const ctx = await load();
  const tags = new ctx.Tags();
  tags.plainTags = [['#A/x', [1, 2]], ['#A/y', [1]], ['#A', [3]], ['#constructor', [4]]];
  const nested = tags.getNestedTags();
  assert.deepEqual(numbers(nested), { A: [3, { x: [2, {}], y: [1, {}] }], constructor: [1, {}] });
  assert.equal(nested.A.id, JSON.stringify(['#A/x', 0]));
  assert.equal(nested.A.children.y.path, 'A/y');
});

test('nested tags rebuild when only the items of a tag change and skip a rebuild for the same items', async () => {
  const ctx = await load({ ZoteroPane: {} });
  const tags = new ctx.Tags();
  let next = [['#A/B', [1]], ['#A/C', [2]]], rebuilt = 0;
  tags.container = { children: [] }; tags.getPlainTags = async () => next; tags.refresh = () => rebuilt++;
  await tags.init();
  assert.equal(rebuilt, 1); assert.equal(tags.nestedTags.A.number, 2);
  next = [['#A/B', [1]], ['#A/C', [2]]];
  await tags.init();
  assert.equal(rebuilt, 1);
  next = [['#A/B', [1, 3]], ['#A/C', [2]]];
  await tags.init();
  assert.equal(rebuilt, 2); assert.equal(tags.nestedTags.A.number, 3);
});

// Tags.getTagMatch before the cache, kept to compare results with.
function compiledTagMatch(rawString: string, tag: string) {
  try {
    const res = rawString.match(/\/(.+)\/(\w*)/);
    let regex;
    if (res) {
      regex = new RegExp(res[1], res[2]);
    } else if (rawString.startsWith("~~")) {
      regex = new RegExp(`^([^${rawString.slice(2)}].+)`);
    } else {
      regex = new RegExp(`^${rawString}(.+)`);
    }
    const arr = tag.match(regex);
    return arr && (arr.slice(1).join("") || arr[0]) || "";
  } catch {
    return tag;
  }
}

test('getTagMatch compiles each pattern once and matches as a freshly compiled pattern did', async () => {
  const counter = countingRegExp();
  let pattern: string | undefined;
  const ctx = await load({ RegExp: counter.RegExp, getPref: () => pattern });
  const names = ['#A/B', '#Topic', 'plain', '~x', '#', 'A#B', '##', '#a/b/c'];
  for (pattern of ['/^#(?:.+/)*(.+)/', '/#(\\w)/gi', '/^#(.)/y', '~~#', '~~', '#', '', '(', '/[/', undefined]) {
    counter.compiled = 0;
    for (let round = 0; round < 3; round++) {
      // With no pattern (undefined) the old code threw on rawString.match() and its catch returned the tag.
      for (const name of names) assert.equal(ctx.Tags.getTagMatch(name), compiledTagMatch(pattern as string, name), `${pattern} ${name}`);
    }
    assert.equal(counter.compiled, pattern === undefined ? 0 : 1, String(pattern));
  }
  // Going back to an earlier pattern compiles it again; a tag that is not a string still comes back unchanged.
  pattern = '#';
  counter.compiled = 0;
  assert.equal(ctx.Tags.getTagMatch('#Topic'), 'Topic');
  assert.equal(ctx.Tags.getTagMatch(undefined), undefined);
  assert.equal(counter.compiled, 1);
});

/** The leaves of the tree a panel with these tags shows for a search text. */
async function searchFixture(names: string[], extra: Record<string, unknown> = {}) {
  const ctx = await load(extra);
  const tags = new ctx.Tags();
  tags.plainTags = names.map((name, index) => [name, [index]]);
  const leaves = (nodes: Record<string, { path: string; children: object }>): string[] =>
    Object.values(nodes).flatMap(node => Object.keys(node.children).length ? leaves(node.children as typeof nodes) : [node.path]);
  return { tags, search: (text: string) => { tags.setSearch(text); return leaves(tags.getNestedTags()); } };
}

test('the nested tag search matches typed text literally and compiles a pattern between slashes once', async () => {
  const counter = countingRegExp();
  const { tags, search } = await searchFixture(['#A/B', '#A/C', '#A/E', '#Lang/c++', '#Lang/(old)', '#Highlight'], { RegExp: counter.RegExp });
  const compiled = (text: string) => { counter.compiled = 0; const result = search(text); return [counter.compiled, ...result]; };
  assert.deepEqual(compiled('b'), [0, 'A/B']);
  assert.deepEqual(compiled('C++'), [0, 'Lang/c++']);
  assert.deepEqual(compiled('('), [0, 'Lang/(old)']);
  assert.deepEqual(compiled('^(c|e)$'), [0]);
  assert.deepEqual(compiled('/^(c|e)$/i'), [1, 'A/C', 'A/E']);
  assert.deepEqual(compiled('/^#h/i'), [1, 'Highlight']);
  assert.equal(search('#').length, 6); assert.equal(search('  ').length, 6);
  // A pattern that does not compile matches nothing until it is completed.
  assert.deepEqual(search('/(/'), []); assert.equal(tags.searchInvalid, true);
  assert.deepEqual(search('/(old)/'), ['Lang/(old)']); assert.equal(tags.searchInvalid, false);
});

test('a global or sticky search pattern tests each tag from its start', async () => {
  const { search } = await searchFixture(['#A/B', '#Highlight', '#Phone', '#Sub']);
  // Without resetting, the match in "#Highlight" leaves lastIndex past the start of the next tag.
  assert.deepEqual(search('/h/gi'), search('/h/i'));
  assert.deepEqual(search('/^#/y'), search('/^#/'));
});

/** A main window with a collection tree selection, its items list and the nested tags panel over the native tag selector. */
async function panelFixture(contents: Fixture[], prefs: Record<string, unknown> = {}, readOnly: number[] = []) {
  const { document, page, UI, create, mutate } = pageFixture();
  const filters: Function[] = [], selectListeners = new Set<() => Promise<void>>(), prefObservers = new Map<string, () => void>();
  const timers = new Map<number, () => void>(), alerts: string[] = [], menus: RenderedProps[][] = [], failures: unknown[] = []; let timer = 0, notify: Function = assert.fail, listed: Fixture[] = [];
  const items = new Map<Fixture, object>();
  const itemOf = (entry: Fixture) => items.get(entry) ?? items.set(entry, { id: entry.id, entry, getTags: () => entry.tags.map(tag => ({ tag })), isPDFAttachment: () => false }).get(entry)!;
  /** A row whose getItems() passes the plugin's filters, as platform/zotero/patches.ts makes it. */
  const row = (libraryID: number, collectionID?: number) => ({ ...(collectionID ? collectionRow(collectionID, [], libraryID) : libraryRow(libraryID)), search: '', async getItems() {
    let result: unknown = contents.filter(entry => (entry.library ?? 1) === libraryID && !entry.deleted && (!collectionID || entry.collections?.includes(collectionID))
      && entry.tags.join().includes(this.search)).map(itemOf);
    for (const filter of filters) result = await filter(result, this);
    return result as Array<{ entry: Fixture }>;
  } });
  const itemsView = { collectionTreeRows: [] as Array<ReturnType<typeof row>>, refreshes: 0,
    async refreshAndMaintainSelection() { this.refreshes++; listed = [...new Set((await Promise.all(this.collectionTreeRows.map(row => row.getItems()))).flat().map(item => item.entry))]; } };
  const native = create({ tag: 'div', id: 'zotero-tag-selector', children: [{ tag: 'div', classList: ['tag-selector'] }] }); page.append(native);
  const eachLibrary = (libraryID: number, change: (entry: Fixture) => void) => contents.filter(entry => (entry.library ?? 1) === libraryID).forEach(change);
  const ctx = await loadWindow({ document, window: { document, setTimeout: (fn: () => void) => { timers.set(++timer, fn); return timer; }, clearTimeout: (id: number) => timers.delete(id),
    confirm: () => true, prompt: () => '#ff0000', alert: (message: string) => alerts.push(message), getComputedStyle: () => ({ height: '0px' }) },
    ColorRNA_default: class { rgb() { return [1, 2, 3]; } }, getElements: (nodes: Iterable<object>) => [...nodes], getErrorMessage: (error: Error) => error.message,
    getPref: (key: string) => key === 'textTagsColumn.match' ? '/^#(?:.+/)*(.+)/' : prefs[key], setPref: (key: string, value: unknown) => { prefs[key] = value; },
    registerNotify: (_types: string[], callback: Function) => { notify = callback; return () => { notify = assert.fail; }; },
    requireCollectionsView: () => ({ onSelect: { addListener: fn => selectListeners.add(fn), removeListener: fn => selectListeners.delete(fn) } }), requireItemsView: () => itemsView, refreshItemsViews: async () => { allRefreshed++; },
    buildMenuPopup: (_position: object, children: RenderedProps[]) => { menus.push(children); return create({ tag: 'menupopup', children }); },
    ZoteroPane: { itemsView }, addon: { api: { storage: { get: () => undefined, set: async (...entry: unknown[]) => stored.push(entry) } }, data: { patch: { getItems: { data: filters } } } },
    ztoolkit: { UI, log: (...data: unknown[]) => failures.push(data), Dialog: class { io: Record<string, unknown>; addCell() { return this; } addButton() { return this; } setDialogData(io) { this.io = io; return this; }
      open() { Object.assign(this.io, { tagName: renamed, _lastButtonId: 'tag-rename', unloadLock: { promise: Promise.resolve() } }); } } },
    Zotero: { isMac: false, DB: { queryAsync: (...query: Parameters<ReturnType<typeof zoteroDB>['queryAsync']>) => zoteroDB(database(contents)).queryAsync(...query) },
      Prefs: { get: (key: string) => prefs[key], registerObserver: (key: string, callback: () => void) => { prefObservers.set(key, callback); return key; }, unregisterObserver: (key: string) => prefObservers.delete(key) },
      Libraries: { userLibraryID: 1, get: (id: number) => ({ editable: !readOnly.includes(id) }) },
      Tags: { getAll: async (libraryID: number) => { const names = new Set<string>(); eachLibrary(libraryID, entry => entry.tags.forEach(tag => names.add(tag))); return [...names].map(tag => ({ tag })); },
        getID: (name: string) => [...new Set(contents.flatMap(entry => entry.tags))].indexOf(name),
        rename: async (libraryID: number, from: string, to: string) => { eachLibrary(libraryID, entry => { entry.tags = entry.tags.map(tag => tag === from ? to : tag); }); await notify('modify', 'item-tag', []); },
        removeFromLibrary: async (libraryID: number, ids: number[]) => { const all = [...new Set(contents.flatMap(entry => entry.tags))]; eachLibrary(libraryID, entry => { entry.tags = entry.tags.filter(tag => !ids.includes(all.indexOf(tag))); }); await notify('remove', 'item-tag', []); } } } });
  for (const file of ['app/hooks.ts', 'upstream/utils/ownedResource.ts', 'upstream/features/collections/collectionItemCountData.ts']) {
    vm.runInNewContext(await script(source(file), { 'app/hooks.ts': 'onCollectionSelect', 'upstream/utils/ownedResource.ts': 'appendOwnedEntry' }[file] ?? 'createCountInvalidator'), ctx);
  }
  ctx.addon.hooks = { onCollectionSelect: ctx.onCollectionSelect };
  let renamed = '', allRefreshed = 0; const stored: unknown[] = [];
  const settle = () => new Promise(resolve => setImmediate(resolve));
  /** Run every timer that is due, however long its delay. */
  const flush = async () => { for (let round = 0; round < 4; round++) { await settle(); const due = [...timers.values()]; timers.clear(); for (const fn of due) fn(); } await settle(); };
  const tags = new ctx.Tags();
  const nodes = () => native.querySelectorAll('.nested-tags-box .item');
  const label = (name: string) => nodes().find(node => node.querySelector('#tag')!.textContent === name)?.querySelector('#tag') ?? assert.fail(`${name} is not in the panel`);
  return { tags, itemsView, native, alerts, menus, failures, flush, create, row, prefObservers, mutate, stored, allRefreshed: () => allRefreshed,
    /** Show an item in the list as Zotero does for one added while the row is open, without asking the row. */
    addRow(entry: Fixture) { contents.push(entry); listed.push(entry); },
    notify: (...data: unknown[]) => notify(...data), filters, selectListeners,
    /** Show rows as a click in the collection tree does: the list loads first, then the tree reports the selection. */
    async open(...rows: Array<ReturnType<typeof row>>) { itemsView.collectionTreeRows = rows; await itemsView.refreshAndMaintainSelection(); await Promise.all([...selectListeners].map(fn => fn())); await flush(); },
    list: () => listed.map(entry => entry.id).sort((a, b) => a - b),
    /** The tags a user can see, with their numbers; * marks a selected tag and ~ one that only other items carry. */
    panel: () => nodes().filter(node => !node.classList.contains('not-in-collection') || native.querySelector('.display-all-tags'))
      .map(node => `${node.querySelector('#tag')!.textContent}:${(node.querySelector('#number') as unknown as { innerText: number }).innerText}${node.classList.contains('selected') ? '*' : ''}${node.classList.contains('not-in-collection') ? '~' : ''}`).join(' '),
    async click(name: string, ctrlKey = false) { label(name).fire('click', { ctrlKey }); await flush(); },
    /** Choose an entry of a tag's context menu; `name` answers the rename dialog. */
    async choose(tag: string, entry: string, name = '') { renamed = name; label(tag).fire('mouseup', { button: 2, screenX: 0, screenY: 0 }); await settle();
      await menus.at(-1)!.find(item => item.attributes?.label === testGetString(entry))!.listeners![0].listener(); await flush(); },
    async type(text: string) { const input = native.querySelector('.nested-tags input')!; input.value = text; input.fire('input'); await flush(); } };
}
const paper = (id: number, tags: string[], collections: number[] = [], library = 1): Fixture => ({ id, library, type: 'regular', collections, tags });

test('selecting a nested tag lists only the items below that tag', async () => {
  const host = await panelFixture([paper(1, ['#ML/deep']), paper(2, ['#MLOps']), paper(3, ['#x_y']), paper(4, ['#xay']), paper(5, ['ML', 'about #ML'])]);
  await host.open(host.row(1));
  assert.equal(host.panel(), 'ML:1 MLOps:1 x_y:1 xay:1');
  await host.click('ML'); assert.deepEqual(host.list(), [1]); assert.equal(host.panel(), 'ML:1* MLOps:1 x_y:1 xay:1');
  await host.click('ML'); assert.deepEqual(host.list(), [1, 2, 3, 4, 5]);
  await host.click('x_y'); assert.deepEqual(host.list(), [3]);
  await host.click('ML', true); assert.deepEqual(host.list(), [1, 3]);
  // Without the key, a tag outside the current result starts a new selection.
  await host.click('MLOps'); assert.deepEqual(host.list(), [2]); assert.equal(host.panel(), 'ML:1 MLOps:1* x_y:1 xay:1');
});

test('opening another collection drops the tag filter of the last one', async () => {
  const host = await panelFixture([paper(1, ['#A'], [20]), paper(2, ['#B'], [21])]);
  await host.open(host.row(1)); await host.click('A'); assert.deepEqual(host.list(), [1]);
  await host.open(host.row(1, 21));
  assert.deepEqual(host.list(), [2]); assert.equal(host.panel(), 'B:1');
  // The rows of the citation dialog and of other library tabs are not this list's.
  await host.click('B');
  assert.deepEqual((await host.row(1).getItems()).map(item => item.entry.id), [1, 2]);
});

test('several selected collections filter together', async () => {
  const host = await panelFixture([paper(1, ['#A', '#Both'], [20]), paper(2, ['#B', '#Both'], [21]), paper(3, ['#Both'], [40], 2), paper(4, ['#C'], [22])]);
  await host.open(host.row(1, 20), host.row(1, 21), host.row(2, 40));
  assert.equal(host.panel(), 'A:1 B:1 Both:3');
  await host.click('B'); assert.deepEqual(host.list(), [2]); assert.equal(host.panel(), 'A:1 B:1* Both:3');
  await host.click('B'); assert.deepEqual(host.list(), [1, 2, 3]); assert.equal(host.panel(), 'A:1 B:1 Both:3');
});

test('a quick search narrows the panel and clearing it brings the tags back', async () => {
  const host = await panelFixture([paper(1, ['#A']), paper(2, ['#B'])]);
  const row = host.row(1); await host.open(row);
  for (const [search, shown] of [['B', 'B:1'], ['', 'A:1 B:1']]) { row.search = search; await host.itemsView.refreshAndMaintainSelection(); await host.flush(); assert.equal(host.panel(), shown); }
});

test('a list that was loaded before the panel existed still gets its tags', async () => {
  const host = await panelFixture([paper(1, ['#A/x']), paper(2, ['#B'])]);
  host.itemsView.collectionTreeRows = [host.row(1)];
  await host.tags.init(); await host.flush();
  assert.equal(host.panel(), 'A:1 B:1'); assert.equal(host.itemsView.refreshes, 0);
});

test('tag changes made elsewhere appear without a new selection and keep the search box', async () => {
  const contents = [paper(1, ['#A']), paper(2, ['#B'])]; const host = await panelFixture(contents);
  await host.open(host.row(1));
  const input = host.native.querySelector('.nested-tags input');
  contents[1].tags = ['#Renamed']; host.notify('modify', 'item-tag', []); await host.flush();
  assert.equal(host.panel(), 'A:1 Renamed:1');
  await host.click('Renamed'); assert.deepEqual(host.list(), [2]);
  contents[0].tags.push('#Renamed/sub'); host.notify('add', 'item-tag', []); await host.flush();
  assert.deepEqual(host.list(), [1, 2]); assert.equal(host.panel(), 'A:1 Renamed:2*');
  // The selected tag is gone, and with it the only node that could lift its filter.
  contents[0].tags.pop(); contents[1].tags = []; host.notify('remove', 'item-tag', []); await host.flush();
  assert.deepEqual(host.list(), [1, 2]); assert.equal(host.panel(), 'A:1');
  assert.equal(host.native.querySelector('.nested-tags input'), input);
  const { refreshes } = host.itemsView; host.notify('modify', 'item', [1]); await host.flush();
  assert.equal(host.itemsView.refreshes, refreshes); assert.deepEqual(host.failures, []);
});

test('an item added to the open row brings its tags into the panel', async () => {
  const host = await panelFixture([paper(1, ['#A'], [20]), paper(2, ['#Elsewhere'], [21])]);
  await host.open(host.row(1, 20)); assert.equal(host.panel(), 'A:1');
  const added = paper(3, [], [20]); host.addRow(added); host.notify('add', 'item', [3]); host.notify('add', 'collection-item', ['20-3']); await host.flush();
  added.tags = ['#Fresh/child']; host.notify('add', 'item-tag', ['3-1']); await host.flush();
  assert.equal(host.panel(), 'A:1 Fresh:1'); assert.equal(host.itemsView.refreshes, 1);
  // Also when the item arrived while the native tag list was showing.
  host.tags.nestedTagsContainer.style.display = 'none'; host.addRow(paper(4, ['#Later'], [20])); host.notify('add', 'collection-item', ['20-4']); await host.flush();
  host.tags.nestedTagsContainer.style.display = ''; await host.tags.init(true); await host.flush();
  assert.equal(host.panel(), 'A:1 Fresh:1 Later:1');
});

test('a tag added in Duplicate Items appears without searching for duplicates again', async () => {
  const first = paper(1, ['#A']), host = await panelFixture([first, paper(2, ['#A'])]); let searches = 0;
  const row = host.row(1), { getItems } = row;
  await host.open(Object.assign(row, { isDuplicates: () => true, getItems() { searches++; return getItems.call(row); } }));
  assert.equal(host.panel(), 'A:2'); searches = 0;
  first.tags.push('#New'); host.notify('add', 'item-tag', ['1-1']); await host.flush();
  assert.equal(host.panel(), 'A:2 New:1'); assert.equal(searches, 0);
});

test('a library that cannot take a rename or removal keeps every library as it was', async () => {
  const contents = () => [paper(1, ['#Shared'], [20]), paper(2, ['#Shared', '#Taken'], [40], 2)];
  for (const [readOnly, name, message] of [[[], '#Taken', 'ui-error-tag-exists'], [[2], '#New', 'ui-error-library-read-only'], [[2], '', 'ui-error-library-read-only']] as const) {
    const papers = contents(), host = await panelFixture(papers, {}, [...readOnly]);
    await host.open(host.row(1, 20), host.row(2, 40));
    await host.choose('Shared', name ? 'ui-rename' : 'ui-remove', name);
    assert.deepEqual(host.alerts, [message]); assert.deepEqual(papers, contents());
  }
});

test('a new tag color is drawn in every items list', async () => {
  const host = await panelFixture([paper(1, ['#A'])]);
  await host.open(host.row(1)); await host.choose('A', 'ui-tag-color');
  assert.deepEqual(plain(host.stored), [[{ key: 'Coloring' }, '#A', { color: '#ff0000' }]]); assert.equal(host.allRefreshed(), 1);
});

test('renaming and removing a nested tag act on every library in view and keep the selection', async () => {
  const contents = [paper(1, ['#A/B', '#A/C'], [20]), paper(2, ['#A/B', '#D'], [40], 2), paper(3, ['#A/B'], [], 3)]; const host = await panelFixture(contents);
  await host.open(host.row(1, 20), host.row(2, 40)); await host.click('A');
  await host.choose('A', 'ui-rename', '#Z');
  assert.deepEqual(contents.map(entry => entry.tags), [['#Z/B', '#Z/C'], ['#Z/B', '#D'], ['#A/B']]);
  assert.equal(host.panel(), 'D:1 Z:2*'); assert.deepEqual(host.list(), [1, 2]);
  await host.choose('Z', 'ui-rename', '#D'); assert.deepEqual(host.alerts, []);
  await host.choose('D', 'ui-remove');
  assert.deepEqual(contents.map(entry => entry.tags), [[], [], ['#A/B']]);
  assert.equal(host.panel(), ''); assert.deepEqual(host.list(), [1, 2]);
});

test('the panel follows the option to show all tags of the library', async () => {
  const prefs: Record<string, unknown> = {}; const host = await panelFixture([paper(1, ['#A'], [20]), paper(2, ['#B'], [21])], prefs);
  await host.open(host.row(1, 20)); assert.equal(host.panel(), 'A:1');
  prefs['tagSelector.displayAllTags'] = true; host.prefObservers.get('tagSelector.displayAllTags')!(); await host.flush();
  assert.equal(host.panel(), 'A:1 B:1~');
  // No item in view carries the tag, so there is nothing to filter by and nothing to highlight.
  await host.click('B'); assert.equal(host.panel(), 'A:1 B:1~'); assert.deepEqual(host.list(), [1]);
  prefs['tagSelector.displayAllTags'] = false; host.prefObservers.get('tagSelector.displayAllTags')!(); await host.flush();
  assert.equal(host.panel(), 'A:1');
});

test('the panel returns when Zotero draws the tag selector again', async () => {
  const host = await panelFixture([paper(1, ['#A'], [20]), paper(2, ['#B'], [21])]);
  await host.open(host.row(1, 20));
  const redraw = async () => { host.native.replaceChildren(); host.mutate(); await host.flush(); assert.equal(host.panel(), '');
    host.native.append(host.create({ tag: 'div', classList: ['tag-selector'] })); host.mutate(); await host.flush(); };
  await redraw(); assert.equal(host.panel(), 'A:1');
  // Also when the native list was showing, which selecting a collection otherwise leaves in place.
  host.tags.nestedTagsContainer.style.display = 'none'; await host.open(host.row(1, 21)); assert.equal(host.tags.nestedTagsContainer.style.display, 'none');
  await redraw(); assert.equal(host.panel(), 'B:1');
  host.tags.nestedTagsContainer.style.display = 'none'; host.native.replaceChildren(host.create({ tag: 'div', classList: ['tag-selector'] }));
  await host.open(host.row(1, 20)); assert.equal(host.panel(), 'A:1');
});

test('the search text stays visible with its results after the panel is rebuilt', async () => {
  const host = await panelFixture([paper(1, ['#C++', '#Rust'], [20]), paper(2, ['#C', '#Rust'], [21])]);
  const input = () => host.native.querySelector('.nested-tags input')!, clear = () => host.native.querySelector('.nested-tags .clear')!;
  await host.open(host.row(1, 20)); assert.equal(clear().style.display, 'none');
  await host.type('c++'); assert.equal(host.panel(), 'C++:1');
  await host.open(host.row(1, 21)); assert.equal(host.panel(), ''); assert.equal(input().value, 'c++'); assert.equal(clear().style.display, '');
  await host.type('/(/'); assert.equal(host.native.querySelector('.nested-tags-box')!.children[0].textContent, testGetString('ui-tag-search-invalid'));
  clear().fire('click'); await host.flush(); assert.equal(host.panel(), 'C:1 Rust:1'); assert.equal(input().value, '');
});

test('the sort menu marks only the current order', async () => {
  const host = await panelFixture([paper(1, ['#A'])], { 'nestedTags.sorted': '2' });
  await host.open(host.row(1));
  host.native.querySelector('.nested-tags-control-icon')!.fire('click', { screenX: 0, screenY: 0 });
  // Zotero 11 reads any value of the attribute, "false" included, as checked.
  assert.deepEqual(plain(host.menus[0].filter(entry => entry.tag === 'menuitem').map(entry => entry.attributes!.checked)), [undefined, undefined, true, undefined]);
});

test('a destroyed panel leaves the list unfiltered and keeps no hooks', async () => {
  const host = await panelFixture([paper(1, ['#A']), paper(2, ['#B'])]);
  await host.open(host.row(1)); await host.click('A'); host.tags.destroy();
  await host.itemsView.refreshAndMaintainSelection(); assert.deepEqual(host.list(), [1, 2]);
  assert.deepEqual([host.filters.length, host.selectListeners.size, host.prefObservers.size], [0, 0, 0]);
});

/** The window parts "Add tags" needs in Zotero 10 or 11, with one library and one item selected in it. */
async function popupFixture(version: 10 | 11, options: { editable?: boolean; items?: number; nested?: boolean; fail?: boolean } = {}) {
  const { document, page, UI, create } = pageFixture(), other = pageFixture();
  const alerts: string[] = [], otherAlerts: string[] = [], saved: number[] = [], calls: string[] = []; let saveError: Error | undefined, live = 0;
  const selected = Array.from({ length: options.items ?? 1 }, (_, id) => ({ id, libraryID: 7, added: new Set<string>(), isEditable: () => options.editable ?? true,
    addTag(tag: string) { this.added.add(tag); }, async saveTx() { if (saveError) throw saveError; saved.push(id); } }));
  const selector = { selectedTags: new Set<string>(), state: {} as { tags?: Array<{ tag: string }> }, uninit() { live--; }, setState(state: object) { Object.assign(this.state, state); },
    getTagsAndScope: async () => ({ tags: [{ tag: '#A' }, { tag: 'plain' }], scope: new Set() }), async onItemViewChanged({ libraryID, collectionTreeRows }) { calls.push(`${libraryID}:${collectionTreeRows.map(row => row.id)}`); } };
  /** Draws the native list as either version's TagSelector does. */
  const init = async (host: string | ReturnType<typeof create>, target: ReturnType<typeof create>, { create }: Pick<ReturnType<typeof pageFixture>, 'create'>) => {
    if (options.fail) throw new Error('no selector');
    assert.equal(typeof host, version === 11 ? 'object' : 'string');
    target.append(create({ tag: 'div', classList: ['tag-selector'], children: [{ tag: 'div', classList: ['tag-selector-filter-container'], children: [{ tag: 'input', id: 'native-search' }] }] }));
    live++; return selector;
  };
  const treeRow = { id: 'L7' };
  const fill = (fixture: ReturnType<typeof pageFixture>, messages: string[], extra: object) => Object.assign(fixture.document.defaultView, { document: fixture.document, setTimeout(callback: () => void, delay?: number) { if (!delay) setImmediate(callback); return 0; }, clearTimeout() {},
    alert: (message: string) => messages.push(message), confirm: () => true, focus() { focusedWindow = this; }, ...extra,
    ...(version === 11 ? { TagSelectorContainer: { init: (target: ReturnType<typeof create>, { container }) => init(container, target, fixture) } } : {}) });
  const menus = [page, other.page].map((page, index) => { const menu = (index ? other : { create }).create({ tag: 'menupopup', id: 'tag-menu' }); page.append(menu); return menu; });
  let focusedWindow: object | undefined, press!: (event: object) => void;
  const main = fill({ document, page, UI, create } as ReturnType<typeof pageFixture>, alerts, {
    Zotero_Tabs: version === 11 ? { selectedIsLibrary: true, selectedID: 'library-2' } : { selectedID: 'zotero-pane' },
    ZoteroPane: { getSelectedItems: () => selected, tagSelector: null, collectionsView: { getRowIndexByID: (id: string) => id === 'L7' ? 0 : false, getRow: () => treeRow } } });
  /** A window that shows only a reader; the one of Zotero 10 has neither tabs nor a pane. */
  const readerWindow = fill(other, otherAlerts, version === 11 ? { Zotero_Tabs: { selectedIsLibrary: false, selectedID: 'reader-1' }, ZoteroPane: { libraryViews: [], getSelectedItems: assert.fail, get tagSelector() { return null; }, set tagSelector(_selector) {} } } : {});
  const open = { ...selected[0], id: 90, added: new Set<string>(), parentItem: undefined };
  const reader = { _window: readerWindow, _item: open, _internalReader: { _primaryView: {} } };
  const of = (node: { ownerDocument: object }) => node.ownerDocument === other.document ? other.UI : UI;
  const ctx = await loadWindow({ document, window: main,
    ColorRNA_default: class { rgb() { return [1, 2, 3]; } }, getElements: (nodes: Iterable<object>) => [...nodes], getErrorMessage: (error: Error) => error.message,
    getPref: () => '/^#(?:.+/)*(.+)/', isEnabel: () => options.nested ?? true, registerShortcut: (_key: string, callback: typeof press) => { press = callback; return () => {}; },
    ZoteroPane: main.ZoteroPane,
    ztoolkit: { UI: { createElement: (doc: object, tag: string, options: object) => of({ ownerDocument: doc }).createElement(doc, tag, options), appendElement: (options: RenderedProps, parent: ReturnType<typeof create>) => of(parent).appendElement(options, parent),
      insertElementBefore: (options: RenderedProps, before: ReturnType<typeof create>) => of(before).insertElementBefore(options, before) }, log() {} },
    Zotero: { getMainWindow: () => main, Notes: { _editorInstances: [] }, Reader: { _readers: [reader], getByTabID: (id: string) => id === 'reader-1' ? reader : undefined }, DB: zoteroDB(database([paper(1, ['#Own']), paper(2, ['#Group/x'], [], 7)])), Libraries: { userLibraryID: 1 }, Prefs: { get: () => false },
      ...(version === 10 ? { TagSelector: { init: (target: ReturnType<typeof create>, { container }) => init(container, target, { create }) } } : {}) } });
  vm.runInNewContext(await script(source('upstream/utils/reader.ts')), ctx);
  const ui = new ctx.AddTags();
  const popup = () => page.querySelector('#AddTags-zotero-tag-selector-container');
  /** Right-clicks `target` and picks a command of the tag menu; returns the selector the command works on. */
  const pick = (fixture: Pick<ReturnType<typeof pageFixture>, 'document'>, target: object, window: { ZoteroPane: { tagSelector: object | null } }) => {
    const menu = menus[fixture.document === document ? 0 : 1]; let used: object | null | undefined;
    fixture.document.dispatchEvent({ type: 'contextmenu', target });
    const command = () => { used = window.ZoteroPane.tagSelector; }; menu.addEventListener('command', command); menu.fire('command'); menu.removeEventListener('command', command); return used;
  };
  return { ui, open, page, pane: main.ZoteroPane, pick: (target: object) => pick({ document }, target, main), pickInReader: (target: object) => pick(other, target, readerWindow), otherAlerts, otherPane: readerWindow.ZoteroPane, otherPopup: () => other.page.querySelector('#AddTags-zotero-tag-selector-container'), focusedWindow: () => focusedWindow === main ? 'main' : focusedWindow,
    async pressInReader() { press({ view: { browsingContext: { topChromeWindow: readerWindow } } }); for (let i = 0; i < 3; i++) await new Promise(resolve => setImmediate(resolve)); }, selector, selected, alerts, saved, calls, popup, focused: () => document.activeElement, live: () => live, failSaves(error?: Error) { saveError = error; },
    tags: () => popup()!.querySelectorAll('#tag').map(node => node.textContent), button: (id: string) => popup()!.querySelector('#' + id)!.fire('click') };
}

for (const version of [10, 11] as const) test(`add tags opens over the selected item's library and releases its tag selector in Zotero ${version}`, async () => {
  const host = await popupFixture(version);
  await host.ui.show();
  assert.equal(host.popup()!.style.visibility, ''); assert.deepEqual(host.calls, ['7:L7']); assert.deepEqual(host.tags(), ['Group']);
  assert.equal(host.focused().getAttribute('placeholder'), testGetString('filter-nested-tags'));
  // The nested list shows the # tags, so the native one below it does not.
  assert.deepEqual(plain(host.selector.state.tags), [{ tag: 'plain' }]);
  host.selector.selectedTags = new Set(['new']); host.failSaves(new Error('disk full')); await host.button('add'); await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(host.alerts, ['disk full']); assert.ok(host.popup());
  host.failSaves(); await host.button('add'); await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(host.saved, [0]); assert.deepEqual([...host.selected[0].added], ['new']);
  assert.equal(host.popup(), null); assert.equal(host.live(), 0);
  for (let i = 0; i < 3; i++) await host.ui.show();
  assert.equal(host.live(), 1); await host.button('cancel'); assert.equal(host.live(), 0);
  // The shortcut pressed twice in a row leaves one popup.
  await Promise.all([host.ui.show(), host.ui.show()]); assert.equal(host.live(), 1);
  host.ui.destroy(); assert.equal(host.live(), 0); assert.equal(host.popup(), null);
});

for (const version of [10, 11] as const) test(`the menus of the native tags in add tags work on the popup's tags in Zotero ${version}`, async () => {
  const host = await popupFixture(version), own = { contextTag: { name: 'other' } }; host.pane.tagSelector = own; await host.ui.show();
  const native = host.popup()!.querySelector('.tag-selector')!, done = () => new Promise(resolve => setImmediate(resolve));
  assert.equal(host.pick(native), host.selector); await done(); assert.equal(host.pane.tagSelector, own);
  assert.equal(host.pick(host.page), own, 'A tag of the library keeps its own selector while the popup is open');
  assert.equal(host.pick(native), host.selector); await host.button('cancel'); assert.equal(host.pane.tagSelector, own); await done();
  assert.equal(host.pick(native), own); assert.equal(host.pane.tagSelector, own);
  // The pane of Zotero 10 has no tag selector until it is shown.
  Reflect.deleteProperty(host.pane, 'tagSelector'); await host.ui.show();
  assert.equal(host.pick(host.popup()!.querySelector('.tag-selector')!), host.selector); await done(); assert.equal(host.pane.tagSelector, undefined);
});

test('pressed in a window that shows a reader, add tags tags the open document in that window', async () => {
  const host = await popupFixture(11); await host.pressInReader();
  assert.equal(host.popup(), null); assert.equal(host.otherPopup()!.style.visibility, ''); assert.deepEqual(host.calls, ['7:L7']);
  assert.deepEqual(host.otherPopup()!.querySelectorAll('#tag').map(node => node.textContent), ['Group']);
  assert.equal(host.pickInReader(host.otherPopup()!.querySelector('.tag-selector')!), host.selector); await new Promise(resolve => setImmediate(resolve)); assert.equal(host.otherPane.tagSelector, null);
  host.selector.selectedTags = new Set(['read']); await host.otherPopup()!.querySelector('#add')!.fire('click'); await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual([[...host.open.added], [...host.selected[0].added]], [['read'], []]);
  assert.equal(host.otherPopup(), null); assert.equal(host.live(), 0); assert.equal(host.otherPane.tagSelector, null);
  // Opening it for the library afterwards closes the one in the other window.
  await host.pressInReader(); await host.ui.show(); assert.equal(host.otherPopup(), null); assert.ok(host.popup()); assert.equal(host.live(), 1);
});

test('for a reader window of Zotero 10, which has no tag selector, add tags opens in the main window', async () => {
  const host = await popupFixture(10); await host.pressInReader();
  assert.equal(host.otherPopup(), null); assert.equal(host.popup()!.style.visibility, ''); assert.equal(host.focusedWindow(), 'main');
  host.selector.selectedTags = new Set(['read']); await host.button('add'); await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual([[...host.open.added], [...host.selected[0].added]], [['read'], []]);
  const readOnly = await popupFixture(10, { editable: false }); await readOnly.pressInReader();
  assert.deepEqual([readOnly.otherAlerts, readOnly.alerts], [[testGetString('ui-tag-target-read-only')], []]);
});

test('add tags works without the nested tags and then lists every tag', async () => {
  const host = await popupFixture(11, { nested: false });
  await host.ui.show();
  assert.deepEqual(plain(host.selector.state.tags), [{ tag: '#A' }, { tag: 'plain' }]); assert.deepEqual(host.tags(), []);
  assert.equal(host.focused().id, 'native-search'); assert.equal(host.popup()!.style.visibility, '');
});

test('add tags says why it cannot tag anything instead of opening', async () => {
  const none = await popupFixture(11, { items: 0 }); await none.ui.show();
  assert.deepEqual(none.alerts, [testGetString('ui-tag-no-target')]); assert.equal(none.popup(), null);
  const readOnly = await popupFixture(11, { editable: false }); await readOnly.ui.show();
  assert.deepEqual(readOnly.alerts, [testGetString('ui-tag-target-read-only')]); assert.equal(readOnly.popup(), null);
  const broken = await popupFixture(11, { fail: true });
  await assert.rejects(broken.ui.show(), /no selector/); assert.equal(broken.popup(), null);
});
