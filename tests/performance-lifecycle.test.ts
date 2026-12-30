import { testGetString, testGetErrorMessage, testGetPreferenceOptionLabel } from './localization.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { script } from './source.mts';
import { domFixture } from './dom-fixture.ts';

const root = new URL('../src/', import.meta.url);
/** A getItems filter that the nested tags code adds to addon.data.patch. */
type ItemFilter = (items: object[], row?: object) => unknown;
async function load(context: vm.Context, ...files: string[]) {
  for (const file of files) vm.runInNewContext(await script(new URL(file, root)), context);
  return context;
}
function deferred<T = unknown>() {
  let resolve: (value: T) => void, reject: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve: resolve!, reject: reject! };
}
const settle = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };
function timers() {
  let id = 0;
  const pending = new Map<number, () => unknown>();
  return {
    pending,
    setTimeout(fn: () => unknown) { pending.set(++id, fn); return id; },
    clearTimeout(key: number) { pending.delete(key); },
    async fire(key: number) { const fn = pending.get(key); pending.delete(key); await fn?.(); await settle(); }
  };
}

test('graph selection bursts coalesce and hidden graphs do not schedule work', async () => {
  const clock = timers(); let refreshed = 0;
  const ctx = await load({ window: clock, ztoolkit: { log: assert.fail } }, 'upstream/features/collections/graphView.ts');
  const view = Object.create(ctx.GraphView.prototype);
  Object.assign(view, { active: true, timers: new Set(), container: { style: { display: '' } }, mode: 'citations',
    refreshGraphView: async () => { refreshed++; } });
  for (let i = 0; i < 100; i++) view.queueSelectionRefresh();
  assert.equal(clock.pending.size, 1);
  await clock.fire([...clock.pending.keys()][0]);
  assert.equal(refreshed, 1);
  view.container.style.display = 'none'; view.queueSelectionRefresh();
  assert.equal(clock.pending.size, 0);
});

test('graph removes selection listeners from the original view after the host replaces it', async () => {
  const listeners = new Set(); let destroyed = 0;
  const original = { onSelect: { addListener: fn => { listeners.add(fn); }, removeListener: fn => { listeners.delete(fn); } },
    onRefresh: { addListener() {}, removeListener() {} }, forceUpdate() {} };
  let current = original;
  const renderer = { containerEl: { style: {} }, destroy() { destroyed++; } };
  const ctx = await load({ window: { removeEventListener() {}, ResizeObserver: class { observe() {} disconnect() {} } },
    addon: { api: {} }, ZoteroPane: { itemsView: original }, requireItemsView: () => current }, 'upstream/utils/ownedResource.ts', 'upstream/features/collections/graphView.ts');
  const view = Object.create(ctx.GraphView.prototype);
  Object.assign(view, { active: true, cleanups: [], timers: new Set(), animationFrames: new Set(),
    container: { remove() {} }, refreshGraphView: async () => {} });
  await view.initIFrame({ contentWindow: { renderer }, addEventListener() {}, removeEventListener() {} });
  assert.equal(listeners.size, 1);
  current = { ...original, onSelect: { addListener() {}, removeListener() { assert.fail('Wrong selection owner'); } } };
  view.destroy(); view.destroy();
  assert.equal(listeners.size, 0); assert.equal(destroyed, 1);
});

test('a collapsed graph creates no renderer and concurrent opening shares one initialization', async () => {
  let loads = 0; const ready = deferred<void>();
  const element = () => ({ style: {}, append() {}, insertBefore() {}, setAttribute() { loads++; } });
  const owner = { document: { querySelector: () => element() } };
  const ctx = await load({
    getPref: key => key === 'graphView.enable' ? false : '300px', config: { addonRef: 'stylepersonal' },
    ztoolkit: { UI: { createElement: (_doc, tag, options) => ({ ...element(), style: options.styles || {} }) } },
    spElement: element, spBuildGraphControls() {}, spMakeGraphResizable() {} }, 'upstream/features/collections/graphView.ts');
  const view = Object.create(ctx.GraphView.prototype);
  Object.assign(view, { owner, active: true, getTheme: () => 'light', setTheme() {}, initIFrame: () => ready.promise });
  await view.createContainer(); assert.equal(loads, 0);
  const first = view.ensureRenderer(); const second = view.ensureRenderer();
  assert.equal(first, second); assert.equal(loads, 1);
  ready.resolve(); await first;
});

test('windows restored while Zotero is still loading start their features once preferences and labels are ready', async () => {
  const uiReady = deferred<void>(), started: unknown[] = [], order: string[] = [];
  const data: { alive: boolean; locale?: object } = { alive: true };
  const window = (loaded: boolean) => ({ ZoteroPane: { loaded } });
  const first = window(true), second = window(true), opening = window(false);
  const ctx = await load({ addon: { data }, spRetiredPreferences: [], getPref: key => key === 'enable' ? false : undefined,
    FeatureRuntime: class { constructor({ window }) { started.push(window); order.push('window'); } async start() {} },
    restoreMissingDefaultPreferences: async () => { order.push('preferences'); }, initLocale() { data.locale = {}; order.push('labels'); },
    registerPrefs: async () => { order.push('pane'); },
    Zotero: { uiReadyPromise: uiReady.promise, getMainWindows: () => [first, second, opening] } }, 'app/hooks.ts');
  const starting = ctx.onStartup();
  await ctx.onMainWindowLoad(second); assert.deepEqual(started, []);
  uiReady.resolve(); await starting;
  assert.deepEqual(order, ['preferences', 'labels', 'pane', 'window', 'window']);
  assert.ok(started[0] === first && started[1] === second);
  opening.ZoteroPane.loaded = true; await ctx.onMainWindowLoad(opening);
  assert.equal(started.length, 3); assert.equal(started[2], opening);
});

test('a plugin disabled while Zotero is still loading registers nothing afterwards', async () => {
  const uiReady = deferred<void>(), data = { alive: true };
  const ctx = await load({ addon: { data }, restoreMissingDefaultPreferences: assert.fail, initLocale: assert.fail, registerPrefs: assert.fail,
    spRegisterCitationUpdates: assert.fail, Zotero: { uiReadyPromise: uiReady.promise, getMainWindows: assert.fail } }, 'app/hooks.ts');
  const starting = ctx.onStartup();
  data.alive = false; uiReady.resolve(); await starting;
});

/** The bootstrap script with a host that, like Zotero, keeps one scope, does not wait for shutdown before enabling again and adds and removes the labels itself. */
async function bootstrapFixture() {
  const ADDON_DISABLE = 4, APP_SHUTDOWN = 2;
  const events: string[] = [], stops: Array<ReturnType<typeof deferred<void>>> = []; let instances = 0, handles = 0;
  const Zotero: { StylePersonal?: { id: number; hooks: object } } = {};
  const ctx = await load({ ADDON_DISABLE, Zotero, ChromeUtils: { importESModule: () => ({ AddonManager: { getAddonByID: async () => null } }) },
    Components: { interfaces: {}, classes: { '@mozilla.org/addons/addon-manager-startup;1': { getService: () => ({ registerChrome() {
      const id = ++handles; events.push(`chrome ${id}`); return { destruct: () => { events.push(`release chrome ${id}`); } };
    } }) } } },
    Services: { io: { newURI: String }, scriptloader: { loadSubScript() {
      if (Zotero.StylePersonal) return;
      const id = ++instances;
      Zotero.StylePersonal = { id, hooks: { onStartup: async () => { events.push(`start ${id}`); }, onShutdown: async () => {
        const done = deferred<void>(); stops.push(done); await done.promise; events.push(`stop ${id}`); delete Zotero.StylePersonal;
      } } };
    } } } }, 'bootstrap.ts');
  return { Zotero, events, stops, quit: () => ctx.shutdown({}, APP_SHUTDOWN),
    enable: () => { events.push('add labels'); return ctx.startup({ rootURI: 'test/' }, 3); },
    disable: async () => { await ctx.shutdown({}, ADDON_DISABLE); events.push('remove labels'); } };
}

test('enabling the plugin again waits for its last shutdown and keeps the new instance', async () => {
  const { Zotero, events, stops, enable, disable } = await bootstrapFixture();
  await enable();
  const stopping = disable(); await new Promise(resolve => setImmediate(resolve));
  const enabling = enable(); await new Promise(resolve => setImmediate(resolve));
  stops[0].resolve(); await Promise.all([stopping, enabling]);
  // Labels removed after they were added again would be missing from the new instance.
  assert.deepEqual(events, ['add labels', 'chrome 1', 'start 1', 'remove labels', 'add labels', 'stop 1', 'release chrome 1', 'chrome 2', 'start 2']);
  assert.equal(Zotero.StylePersonal?.id, 2);
});

test('quitting waits until the plugin has saved and stopped', async () => {
  const { stops, enable, quit } = await bootstrapFixture();
  await enable(); let finished = false;
  const quitting = quit().then(() => { finished = true; });
  await new Promise(resolve => setImmediate(resolve)); assert.equal(finished, false);
  stops[0].resolve(); await quitting; assert.equal(finished, true);
});

test('a plugin disabled again before it could restart stays off', async () => {
  const { Zotero, events, stops, enable, disable } = await bootstrapFixture();
  await enable();
  const pending = [disable(), enable(), disable()];
  await new Promise(resolve => setImmediate(resolve));
  stops[0].resolve(); await Promise.all(pending);
  assert.equal(Zotero.StylePersonal, undefined); assert.equal(stops.length, 1);
  assert.deepEqual(events.filter(event => !event.includes('labels')), ['chrome 1', 'start 1', 'stop 1', 'release chrome 1']);
  await enable(); assert.equal(Zotero.StylePersonal!.id, 2);
});

test('shared hooks install once, restore on the last release and capture new host hooks on reload', async () => {
  const clock = timers(); let filters = 0, menus = 0;
  let receivedOptions;
  const original = async (options?) => { receivedOptions = options; return ['first']; };
  const prototype = { getItems: original };
  const menu = () => 'menu-result'; const itemsView = { _displayColumnPickerMenu: menu };
  const ctx = await load({ window: clock, requireItemsView: () => itemsView,
    Zotero: { CollectionTreeRow: { prototype } }, addon: { data: { alive: true, patch: {
      getItems: { data: [items => { filters++; return items; }] }, _displayColumnPickerMenu: { data: [() => menus++] }
    } } } }, 'upstream/utils/ownedResource.ts', 'upstream/platform/zotero/patches.ts');
  const a = ctx.patchAll(), installed = prototype.getItems, b = ctx.patchAll();
  assert.equal(prototype.getItems, installed);
  assert.deepEqual(await prototype.getItems(), ['first']); assert.equal(filters, 1);
  await prototype.getItems({ unfiltered: true }); assert.deepEqual(receivedOptions, { unfiltered: true }); assert.equal(filters, 1);
  assert.equal(itemsView._displayColumnPickerMenu(), 'menu-result'); itemsView._displayColumnPickerMenu();
  assert.equal(clock.pending.size, 1); await clock.fire([...clock.pending.keys()][0]); assert.equal(menus, 1);
  a(); a(); assert.equal(prototype.getItems, installed);
  b(); assert.equal(prototype.getItems, original); assert.equal(itemsView._displayColumnPickerMenu, menu);
  const newer = async () => ['newer']; prototype.getItems = newer;
  const c = ctx.patchAll(); assert.deepEqual(await prototype.getItems(), ['newer']);
  c(); assert.equal(prototype.getItems, newer);
});

test('notifier callbacks queued before unregister do no work after cleanup', async () => {
  let observer, notified = 0, removed = 0;
  const ctx = await load({ addon: { data: { alive: true } },
    Zotero: { Notifier: { registerObserver(value) { observer = value; return 1; }, unregisterObserver() { removed++; } } } },
    'upstream/platform/zotero/notifier.ts');
  const stop = ctx.registerNotify(['item'], () => notified++);
  await observer.notify(); stop(); stop(); await observer.notify();
  assert.equal(notified, 1); assert.equal(removed, 1);
});

test('an observer outlives the window that was active when it was registered', async () => {
  const window = new EventTarget(), observers = new Map<number, { notify(): Promise<void> }>(); let notified = 0;
  const ctx = await load({ window, addon: { data: { alive: true } }, Zotero: { Notifier: {
    registerObserver(value) { observers.set(1, value); return 1; }, unregisterObserver(id) { observers.delete(id); } } } },
    'upstream/platform/zotero/notifier.ts');
  const stop = ctx.registerNotify(['tab'], () => notified++);
  window.dispatchEvent(new Event('unload'));
  await observers.get(1)?.notify();
  assert.equal(notified, 1);
  stop(); assert.equal(observers.size, 0);
});

test('closing a window keeps the custom style of readers in the other windows', async () => {
  const styledDocument = () => {
    const styles = new Map<string, any>();
    const root = { appendChild(node) { styles.set(node.id, node); node.remove = () => styles.delete(node.id); } };
    return { styles, documentElement: root, getElementById: id => styles.get(id) ?? null, createElementNS: (_ns, localName) => ({ localName }) };
  };
  const observers = new Map<object, { key: string; run(): void }>(), handlers: Function[] = [];
  const prefs = { 'test.function.styleEditor.enable': true, 'test.styleEditor.value': 'a {}' };
  const readers = [{ doc: styledDocument() }, { doc: styledDocument() }], windows = [styledDocument(), styledDocument()];
  const ctx = await load({ config: { addonRef: 'test', addonID: 'test@example.org' }, isEnabel: key => prefs[`test.function.${key}.enable`],
    getReaderInstances: () => readers, getReaderOuterDocument: reader => reader.doc,
    ztoolkit: { UI: { createElement: (_doc, _tag, options) => ({ id: options.id }) } },
    Zotero: { Tags: { getColors: () => new Map() }, CollectionTreeRow: class {},
      Reader: { registerEventListener: (_type, handler) => handlers.push(handler), unregisterEventListener: (_type, handler) => handlers.splice(handlers.indexOf(handler), 1) },
      Prefs: { get: key => prefs[key], registerObserver(key, run) { const id = {}; observers.set(id, { key, run }); return id; }, unregisterObserver: id => observers.delete(id) } } },
    'upstream/platform/zotero/patches.ts', 'upstream/features/workspace/styleElement.ts', 'upstream/features/workspace/style.ts');
  const custom = document => document.styles.get('test-custom-style')?.textContent;
  const setStyle = value => { prefs['test.styleEditor.value'] = value; for (const { key, run } of observers.values()) if (key === 'test.styleEditor.value') run(); };
  const [stopFirst, stopSecond] = windows.map(document => ctx.addStyle(document)); await settle();
  assert.deepEqual([...readers.map(reader => reader.doc), ...windows].map(custom), ['a {}', 'a {}', 'a {}', 'a {}']);
  assert.equal(handlers.length, 1);
  stopFirst(); setStyle('b {}'); await settle();
  assert.deepEqual([...readers.map(reader => reader.doc), ...windows].map(custom), ['b {}', 'b {}', undefined, 'b {}']);
  const opened = styledDocument(); handlers[0]({ doc: opened }); assert.equal(custom(opened), 'b {}');
  stopSecond();
  assert.deepEqual([...readers.map(reader => reader.doc), ...windows].map(custom), [undefined, undefined, undefined, undefined]);
  assert.equal(handlers.length, 0); assert.equal(observers.size, 0);
});

test('the tab menu opens from any part of a tab and marks only the groups that hold the item', async () => {
  const dom = domFixture(), bar = new dom.Element(), tab = new dom.Element(), title = new dom.Element(), italic = new dom.Element('i');
  tab.className = 'tab'; tab.dataset.id = 'tab-7'; title.append(italic); tab.append(title); bar.append(tab);
  const items: Array<{ tag: string; attributes: Record<string, unknown> }> = [];
  const popup = Object.assign(new dom.Element('menupopup'), { state: 'open', isConnected: true, querySelectorAll: () => [] });
  // The bar belongs to a window that is not the active one.
  const ctx = await load({ document: { querySelectorAll: () => [] }, getElements: nodes => [...nodes], getString: key => key,
    addon: { api: { tabManager: { getTabGroups: async () => [{ name: 'in', itemIDs: [7] }, { name: 'out', itemIDs: [] }] } } },
    Zotero_Tabs: { _tabs: [] },
    ztoolkit: { log() {}, UI: { appendElement(options) { items.push(options); return { isConnected: true, querySelector: () => popup }; } } } },
    'upstream/features/tabs/tabMenu.ts');
  ctx.patchTabMenu({ querySelector: () => bar, querySelectorAll: () => [popup], defaultView: { Zotero_Tabs: { _tabs: [{ id: 'tab-7', data: { itemID: 7 } }] } } });
  for (const target of [italic, title, tab]) {
    items.length = 0; bar.fire('contextmenu', { target }); await settle();
    assert.deepEqual(items.map(({ attributes }) => attributes.label).filter(Boolean), ['show-in-file-explorer', 'assign-to-tab-group', 'in', 'out']);
  }
  // The toolkit writes every value but undefined as an attribute, and Zotero 11 takes any "checked" attribute as checked.
  assert.deepEqual(items.filter(({ attributes }) => attributes.type === 'checkbox').map(({ attributes }) => attributes.checked), [true, undefined]);
  items.length = 0; bar.fire('contextmenu', { target: bar }); await settle(); assert.equal(items.length, 0);
});

async function storageFixture(write: (text: string) => Promise<unknown>) {
  const clock = timers();
  const ctx = await load({ window: clock, Zotero: { File: { putContentsAsync: (_file, text) => write(text) } },
    getPref: () => true, ztoolkit: { log: assert.fail } }, 'upstream/platform/persistence/storage.ts');
  const storage = Object.create(ctx.LocalStorage.prototype);
  Object.assign(storage, { disposed: false, writeVersion: 0, lock: { promise: Promise.resolve() }, filename: 'fixture.json', cache: {} });
  return { storage, clock };
}

test('local storage serializes writes and drains newer changes before disposal finishes', async () => {
  const writes: Array<{ text: string; done: ReturnType<typeof deferred<void>> }> = [];
  const { storage, clock } = await storageFixture(text => { const done = deferred<void>(); writes.push({ text, done }); return done.promise; });
  const item = { key: 'A' };
  await storage.set(item, 'value', 1); const first = storage.flush();
  await storage.set(item, 'value', 2); assert.equal(storage.flush(), first);
  const disposal = storage.dispose(); await settle(); assert.equal(writes.length, 1);
  writes[0].done.resolve(); await settle(); assert.equal(writes.length, 2);
  assert.equal(JSON.parse(writes[1].text).A.value, 2);
  writes[1].done.resolve(); await disposal;
  assert.equal(storage.writeVersion, 0); assert.equal(clock.pending.size, 0);
});

test('failed storage writes remain dirty and can be retried', async () => {
  let attempts = 0;
  const { storage } = await storageFixture(async () => { if (++attempts === 1) throw new Error('disk'); });
  await storage.set({ key: 'A' }, 'value', 'kept');
  await assert.rejects(storage.flush(), /disk/);
  assert.equal(storage.cache.A.value, 'kept'); assert.ok(storage.writeVersion > 0);
  await storage.flush(); assert.equal(storage.writeVersion, 0); assert.equal(attempts, 2);
});

test('local storage reads create no entries, so asking about an item never persists it', async () => {
  const writes: string[] = [];
  const { storage } = await storageFixture(async text => { writes.push(text); });
  assert.equal(storage.get({ key: 'A' }, 'readingTime'), undefined);
  assert.equal(storage.get({ key: 'A' }, 'readingTime'), undefined);
  await storage.set({ key: 'B' }, 'value', 1); await storage.flush();
  assert.deepEqual(Object.keys(JSON.parse(writes[0])), ['B']);
});

test('empty entries of a loaded storage file are dropped and stored values read back unchanged', async () => {
  const writes: string[] = [];
  const reading = { page: 2, data: { 0: 40 } };
  const ctx = await load({ window: timers(), IOUtils: { exists: async path => path === 'data/fixture.json' }, PathUtils: { isAbsolute: () => false, joinRelative: (dir, name) => `${dir}/${name}` },
    Zotero: { DataDirectory: { dir: 'data' }, Promise: { defer: deferred },
      File: { getContentsAsync: async () => JSON.stringify({ A: {}, B: { readingTime: reading }, C: {} }), putContentsAsync: async (_file, text) => { writes.push(text); } } },
    getPref: () => true, ztoolkit: { log() {} } }, 'upstream/platform/persistence/storage.ts');
  const storage = new ctx.LocalStorage('fixture'); await storage.lock.promise;
  assert.equal(storage.filename, 'data/fixture.json');
  assert.equal(storage.get({ key: 'A' }, 'readingTime'), undefined);
  assert.equal(JSON.stringify(storage.get({ key: 'B' }, 'readingTime')), JSON.stringify(reading));
  await storage.set({ key: 'D' }, 'rank', 'Q1'); await storage.flush();
  assert.deepEqual(JSON.parse(writes[0]), { B: { readingTime: reading }, D: { rank: 'Q1' } });
});

/** Note storage on a fake add-on item whose getNotes(), like Zotero's, lists the untrashed child notes. */
async function noteStorageFixture({ holdSaves = false } = {}) {
  let nextID = 10, lookups = 0, created = 0, noteLists = 0;
  const notes = new Map<number, Note>(), heldSaves: Array<() => void> = [];
  const parent = { id: 1, key: 'ADDONKEY', childIDs: [] as number[], getNotes() { noteLists++; return this.childIDs.filter(id => !notes.get(id)!.deleted); } };
  class Note {
    id = nextID++; parentID: number | false = false; deleted = false; note = ''; _displayTitle = '';
    setNote(text: string) { this.note = text; this._displayTitle = text.split('\n')[0]; }
    async saveTx() {
      if (holdSaves) await new Promise<void>(resolve => heldSaves.push(resolve));
      if (!notes.has(this.id)) { notes.set(this.id, this); parent.childIDs.push(this.id); }
    }
    async eraseTx() { erase(this); }
  }
  const resolve = (id: number) => { lookups++; return notes.get(id) || false; };
  const ctx = await load({ window: timers(), getPref: () => true, ztoolkit: { log: assert.fail },
    Zotero: { Item: class extends Note { constructor() { super(); created++; } },
      Items: { get: resolve, getLibraryAndKeyFromID: id => notes.has(id) && { libraryID: 1, key: String(id) }, getByLibraryAndKey: (_library, key) => resolve(Number(key)) } } },
    'upstream/platform/persistence/storage.ts');
  const storage = new ctx.AddonItem(); storage.item = parent;
  // Notes arriving or leaving through sync, outside the storage.
  const sync = (key: string, data: object) => { const note = new Note(); note.parentID = parent.id; note.setNote(`${key}\n${JSON.stringify(data)}`); notes.set(note.id, note); parent.childIDs.push(note.id); return note; };
  const erase = (note: Note) => { notes.delete(note.id); parent.childIDs.splice(parent.childIDs.indexOf(note.id), 1); };
  return { storage, sync, erase, notes, lookups: () => lookups, created: () => created, noteLists: () => noteLists,
    releaseSaves: () => { for (const release of heldSaves.splice(0)) release(); } };
}

// Sync and other library changes reach the storage in later event-loop turns, never inside a render pass.
const nextTurn = () => new Promise(resolve => setImmediate(resolve));

test('note storage completes a write it accepted before being disposed', async () => {
  const f = await noteStorageFixture({ holdSaves: true });
  const writing = f.storage.set({ key: 'NEWKEY00' }, 'readingTime', 5);
  await nextTurn();
  const disposing = f.storage.dispose();
  f.releaseSaves(); await writing; await disposing;
  const saved = [...f.notes.values()].map(note => note.note);
  assert.equal(saved.length, 1);
  assert.match(saved[0], /^NEWKEY00\n.*"readingTime":5/);
});

test('note storage rechecks an indexed note that sync rewrote for another key', async () => {
  const f = await noteStorageFixture();
  const note = f.sync('AAAAAAAA', { readingTime: 1 });
  assert.equal(f.storage.get({ key: 'AAAAAAAA' }, 'readingTime'), 1);
  note.setNote(`BBBBBBBB\n${JSON.stringify({ readingTime: 99 })}`);
  assert.equal(f.storage.get({ key: 'AAAAAAAA' }, 'readingTime'), undefined);
  assert.equal(f.storage.get({ key: 'BBBBBBBB' }, 'readingTime'), 99);
  await f.storage.set({ key: 'AAAAAAAA' }, 'readingTime', 5);
  assert.match(note.note, /"readingTime":99/);
  assert.equal(f.created(), 1);
});

test('note storage lists the add-on notes once per render pass, not once per row', async () => {
  const f = await noteStorageFixture();
  f.sync('AAAAAAAA', { readingTime: 1 });
  await nextTurn();
  const before = f.noteLists();
  for (let row = 0; row < 100; row++) f.storage.get({ key: `ROW${row}` }, 'readingTime');
  assert.equal(f.noteLists() - before, 1);
  f.sync('LATER000', { readingTime: 2 });
  await nextTurn();
  assert.equal(f.storage.get({ key: 'LATER000' }, 'readingTime'), 2);
});

test('note storage finds keys in an index built from one scan, including notes it created or sync added later', async () => {
  const { storage, sync, lookups, created } = await noteStorageFixture();
  sync('AAAAAAAA', { readingTime: 1 }); sync('BBBBBBBB', { readingTime: 2 });
  const missing = { key: 'CCCCCCCC' };
  assert.equal(storage.get(missing, 'readingTime'), undefined);
  const scanned = lookups();
  for (let i = 0; i < 5; i++) assert.equal(storage.get(missing, 'readingTime'), undefined);
  assert.equal(storage.get({ key: 'AAAAAAAA' }, 'readingTime'), 1);
  assert.equal(lookups(), scanned, 'a miss scanned the notes again');
  await storage.set({ key: 'DDDDDDDD' }, 'readingTime', 4); assert.equal(created(), 1);
  const afterCreate = lookups();
  assert.equal(storage.get({ key: 'DDDDDDDD' }, 'readingTime'), 4); assert.equal(storage.get(missing, 'readingTime'), undefined);
  assert.equal(lookups(), afterCreate, 'the created note was not added to the index');
  sync('CCCCCCCC', { readingTime: 3 });
  await nextTurn();
  assert.equal(storage.get(missing, 'readingTime'), 3);
});

test('note storage does not serve notes that sync replaced, trashed or erased from its index', async () => {
  const { storage, sync, erase } = await noteStorageFixture();
  const first = sync('AAAAAAAA', { readingTime: 1 }); sync('BBBBBBBB', { readingTime: 2 });
  const item = { key: 'AAAAAAAA' };
  assert.equal(storage.get(item, 'readingTime'), 1);
  // Same note count: one note erased and its replacement synced in.
  erase(first); const second = sync('AAAAAAAA', { readingTime: 5 });
  await nextTurn();
  assert.equal(storage.get(item, 'readingTime'), 5);
  await storage.set(item, 'readingTime', 6);
  assert.match(second.note, /"readingTime":6/); assert.match(first.note, /"readingTime":1/);
  second.deleted = true;
  assert.equal(storage.get(item, 'readingTime'), undefined);
});

test('note storage never creates a second note for a key, even when its index missed a change', async () => {
  const { storage, sync, created } = await noteStorageFixture();
  const other = sync('OTHERKEY', { value: 1 });
  assert.equal(storage.get({ key: 'NEWKEY00' }, 'value'), undefined);
  // Sync rewrites a note in place, which neither the note count nor the note IDs reveal.
  other.setNote(`NEWKEY00\n${JSON.stringify({ value: 2 })}`);
  await storage.set({ key: 'NEWKEY00' }, 'value', 3);
  assert.equal(created(), 0); assert.match(other.note, /"value":3/);
  await storage.set({ key: 'FRESHKEY' }, 'value', 1); await storage.set({ key: 'FRESHKEY' }, 'value', 2);
  assert.equal(created(), 1); assert.equal(storage.get({ key: 'FRESHKEY' }, 'value'), 2);
});

async function tagsFixture() {
  const clock = timers();
  const ctx = await load({ window: clock, addon: { api: {} }, ZoteroPane: {}, getPref: () => '#', getString: testGetString, ztoolkit: { log: assert.fail }, getElements: () => [] }, 'upstream/features/tags/tags.ts');
  ctx.Tags.prototype.prepare = () => {};
  return { tags: new ctx.Tags(), clock };
}

test('nested tags filter only the listed rows, share one update per burst and release every hook', async () => {
  const clock = Object.assign(timers(), { document: { documentElement: { appendChild() {} } } }), filters: ItemFilter[] = [], listeners = new Set(), observers = new Set<string>(), updates: number[] = [];
  let removedStyles = 0, notifier = 0;
  const item = (id: number, tag: string) => ({ id, getTags: () => [{ tag }], isPDFAttachment: () => false });
  const items = [item(1, '#A/x'), item(2, '#B')], row = { id: 'C1' }, other = { id: 'C2' };
  const itemsView = { collectionTreeRows: [row] };
  const ctx = await load({ window: clock, getString: testGetString, getPref: () => '#',
    ColorRNA_default: class { rgb() { return [1, 2, 3]; } }, getElements: () => [],
    addon: { api: {}, hooks: { onCollectionSelect() {} }, data: { alive: true, patch: { getItems: { data: filters } } } },
    ZoteroPane: { itemsView, tagSelector: {} }, spTagWithin: (path, parent, separator) => path === parent || path.startsWith(parent + separator),
    registerNotify: () => { notifier++; return () => notifier--; },
    requireCollectionsView: () => ({ onSelect: { addListener: fn => listeners.add(fn), removeListener: fn => listeners.delete(fn) } }),
    ztoolkit: { UI: { createElement: () => ({ remove: () => removedStyles++ }) }, log: assert.fail },
    Zotero: { Promise: { delay: async () => {} }, Prefs: { get: () => false, registerObserver: key => { observers.add(key); return key; }, unregisterObserver: key => observers.delete(key) } }
  }, 'upstream/utils/ownedResource.ts', 'upstream/features/collections/collectionItemCountData.ts', 'upstream/features/tags/tags.ts');
  const { updateTagsIn } = ctx.Tags.prototype;
  ctx.Tags.prototype.updateTagsIn = function () { updateTagsIn.call(this); updates.push([...this.rowItems.values()][0].all.length); };
  const stop = await ctx.initTags({ aborted: false }); const tags = ctx.addon.api.tagsUI;
  assert.deepEqual([filters.length, listeners.size, notifier, clock.pending.size], [1, 1, 1, 1]);
  assert.equal(filters[0](items, other), items, 'a row shown in another list is left alone');
  assert.equal(clock.pending.size, 1);
  for (let i = 0; i < 100; i++) filters[0]([], row);
  assert.equal(filters[0](items, row), items);
  assert.equal(clock.pending.size, 2);
  await clock.fire([...clock.pending.keys()].at(-1)!);
  assert.deepEqual(updates, [2]);
  tags.state.A = { select: true };
  assert.deepEqual(Array.from(filters[0](items, row) as object[]), [items[0]]);
  stop();
  assert.equal(clock.pending.size, 0);
  assert.deepEqual([filters.length, listeners.size, notifier, observers.size, removedStyles], [0, 0, 0, 0, 1]);
});

test('tag refresh and teardown cancel all owned timers, including callbacks already dequeued', async () => {
  const { tags, clock } = await tagsFixture(); let ran = 0;
  const id = tags.schedule(() => ran++); const stale = clock.pending.get(id)!;
  tags.clearRenderTimers(); await stale(); await settle(); assert.equal(ran, 0);
  const queued = tags.schedule(() => ran++), callback = clock.pending.get(queued)!;
  clock.pending.delete(queued); callback(); tags.clearRenderTimers(); await settle(); assert.equal(ran, 0);
  for (let i = 0; i < 100; i++) tags.schedule(() => ran++);
  tags.destroy(); assert.equal(clock.pending.size, 0);
  assert.equal(tags.schedule(() => ran++), undefined);
});

test('late tag initialization cannot overwrite a newer selection and cached tag sets reuse counts', async () => {
  const { tags } = await tagsFixture(); const a = deferred<Array<[string, number[]]>>(), b = deferred<Array<[string, number[]]>>(); let calls = 0;
  tags.container = { children: [] }; tags.getPlainTags = () => (++calls === 1 ? a.promise : b.promise);
  const rendered: unknown[] = []; tags.refresh = async () => rendered.push([...tags.plainTags]);
  const older = tags.init(true), newer = tags.init(true);
  b.resolve([['#new', [1]]]); await newer; a.resolve([['#old', [1]]]); await older;
  assert.deepEqual(rendered, [[['#new', [1]]]]);
  let reads = 0;
  const items = [1, 2].map(id => ({ id, getTags: () => { reads++; return [{ tag: '#tag' }]; }, isPDFAttachment: () => false }));
  for (const all of [items, [...items].reverse()]) { tags.rowItems.set('C1', { all, shown: all }); tags.updateTagsIn(); }
  assert.equal(reads, 2); assert.equal(tags.tagsIns.size, 1);
});

test('TLDR edits save on change to the bound item and discard late results after switching or typing', async () => {
  let options; const events = new Map(); const responses: Array<ReturnType<typeof deferred>> = [], writes: unknown[][] = [];
  const input = { isConnected: true, value: '', addEventListener: (type, callback) => events.set(type, callback) };
  const body = { isConnected: true, querySelector: () => input };
  const ctx = await load({ config: { addonID: 'test', addonRef: 'test' }, getPref: () => false, getString: testGetString,
    Zotero: { ItemPaneManager: { registerSection(value) { options = value; return 'tldr'; }, unregisterSection() {} },
      HTTP: { request() { const response = deferred(); responses.push(response); return response.promise; } } },
    ztoolkit: { log: assert.fail, ExtraField: { getExtraField: item => item.saved || '', setExtraField: async (item, key, value) => writes.push([item.id, value]) } },
    getTldrTextFromResponse: response => response.text,
    prepareTldrText: async (text, { persist }) => { await persist(text); return text; } }, 'upstream/features/reader/TLDR.ts');
  const stop = ctx.registerTLDRPane({ MozXULElement: { insertFTLIfNeeded() {} } });
  options.onInit({ body }); assert.equal(events.has('keyup'), false);
  const a = { id: 1, getField: () => 'doi-a' }, b = { id: 2, saved: 'Saved B', getField: () => 'doi-b' };
  const old = options.onRender({ body, item: a });
  options.onItemChange({ body, item: b, tabType: 'library', setEnabled() {} });
  await options.onRender({ body, item: b });
  responses[0].resolve({ response: { text: 'Late A' } }); await old;
  assert.equal(input.value, 'Saved B'); assert.equal(writes.length, 0);
  const pending = options.onRender({ body, item: a });
  input.value = 'My draft'; events.get('input')();
  responses[1].resolve({ response: { text: 'Late lookup' } }); await pending;
  assert.equal(input.value, 'My draft'); assert.equal(writes.length, 0);
  await events.get('change')(); assert.deepEqual(writes, [[1, 'My draft']]);
  stop(); input.value = 'After stop'; await events.get('change')(); assert.equal(writes.length, 1);
});

test('reading timers do not overlap and ignore a reader replaced while lookup is pending', async () => {
  let callback, calls = 0, writes = 0;
  const pending = deferred(); const original = { _item: { parentItem: { key: 'A' } }, get _initPromise() { calls++; return pending.promise; } };
  let selected = original;
  const ctx = await load({ window: { setInterval(fn) { callback = fn; return 1; }, clearInterval() {}, addEventListener() {}, removeEventListener() {} },
    getPref: () => 20, isReadingProgressRecordingEnabled: () => true, Zotero_Tabs: { selectedID: 'reader' },
    registerNotify: () => () => {},
    Zotero: { Reader: { getByTabID: () => selected } }, addon: { api: { storage: { updateReadingTime: () => writes++ } } },
    ztoolkit: { log: assert.fail } }, 'upstream/features/reader/record.ts');
  const recorder = new ctx.Record(); const first = callback(); await callback(); assert.equal(calls, 1);
  selected = { _item: { parentItem: { key: 'B' } }, _initPromise: Promise.resolve() }; pending.resolve(original); await first;
  assert.equal(writes, 0); recorder.destroy();
});

/** Storage that, like note storage, returns a parsed copy and records the total of every write. */
function readingTimeStorage() {
  const stored = new Map<string, string>(); const writes: Array<[string, number]> = [];
  const total = (value: { data: Record<string, number> }) => Object.values(value.data).reduce((sum, seconds) => sum + seconds, 0);
  return { writes,
    get(item: { key: string }) { const text = stored.get(item.key); return text === undefined ? undefined : JSON.parse(text); },
    updateReadingTime(item: { key: string }, update) { return this.set(item, 'readingTime', update(this.get(item))); },
    async set(item: { key: string }, _key: string, value: { data: Record<string, number> }) { stored.set(item.key, JSON.stringify(value)); writes.push([item.key, total(value)]); } };
}

/** A recorder reading PDFs in tabs A and B; read() lets 20-second recording ticks pass on the selected tab. */
async function recorderFixture(storage: object, log: (message: string, error: unknown) => void = assert.fail) {
  let now = 0, position = 0, tick: (() => Promise<void>) | undefined, tabNotify: ((...data: unknown[]) => unknown) | undefined, unregistered = 0;
  const listeners = new Map<string, () => unknown>();
  const reader = (key: string) => ({ _item: { parentItem: { key } }, _internalReader: { _lastView: { _iframeWindow: { PDFViewerApplication: { pagesCount: 3,
    pdfViewer: { _location: { pageNumber: 1, left: 0, top: 0, scale: 1 } } } } } } });
  const readers: Record<string, ReturnType<typeof reader>> = { A: reader('A'), B: reader('B') }; const tabs = { selectedID: 'A' };
  const ctx = await load({ window: { setInterval(fn) { tick = fn; return 1; }, clearInterval() { tick = undefined; },
    addEventListener(type, fn) { listeners.set(type, fn); }, removeEventListener(type) { listeners.delete(type); } },
  Date: { now: () => now }, getPref: () => 20, isReadingProgressRecordingEnabled: () => true, Zotero_Tabs: tabs,
  registerNotify: (types, callback) => { assert.deepEqual([...types], ['tab']); tabNotify = callback; return () => { unregistered++; }; },
  Zotero: { Reader: { getByTabID: id => readers[id] } }, addon: { api: { storage } },
  ztoolkit: { log } }, 'upstream/features/reader/record.ts');
  const recorder = new ctx.Record();
  const read = async (seconds: number) => {
    for (let elapsed = 0; elapsed < seconds; elapsed += 20) {
      now += 20_000;
      // Scrolling on keeps the recorder from treating the reader as idle.
      readers[tabs.selectedID]._internalReader._lastView._iframeWindow.PDFViewerApplication.pdfViewer._location.top = ++position;
      await tick?.();
    }
  };
  return { recorder, read, select: (key: 'A' | 'B') => { tabs.selectedID = key; }, fire: (type: string) => listeners.get(type)!(),
    selectTab: (key: 'A' | 'B') => { tabs.selectedID = key; return tabNotify!('select', 'tab', [key], {}); }, unregistered: () => unregistered };
}

test('reading time is saved once per save interval rather than on every recording tick', async () => {
  const storage = readingTimeStorage();
  const { recorder, read } = await recorderFixture(storage);
  await read(100);
  assert.deepEqual(storage.writes, []);
  await read(20);
  assert.deepEqual(storage.writes, [['A', 120]]);
  await read(220);
  assert.deepEqual(storage.writes, [['A', 120], ['A', 240]]);
  await recorder.destroy();
  assert.deepEqual(storage.writes, [['A', 120], ['A', 240], ['A', 340]]);
});

test('reading time is saved at once when the reader switches item, the window deactivates or the recorder stops', async () => {
  const storage = readingTimeStorage();
  const { recorder, read, select, fire } = await recorderFixture(storage);
  await read(40);
  select('B'); await read(20);
  assert.deepEqual(storage.writes, [['A', 40]]);
  await fire('deactivate');
  assert.deepEqual(storage.writes, [['A', 40], ['B', 20]]);
  await read(20);
  fire('activate'); await read(20);
  // A is read back from storage, so its saved 40 seconds are neither lost nor counted twice.
  select('A'); await read(20);
  assert.deepEqual(storage.writes, [['A', 40], ['B', 20], ['B', 40]]);
  await recorder.destroy();
  assert.deepEqual(storage.writes, [['A', 40], ['B', 20], ['B', 40], ['A', 60]]);
});

test('reading time of the item left behind is saved as soon as another tab is selected', async () => {
  const storage = readingTimeStorage();
  const { recorder, read, selectTab, unregistered } = await recorderFixture(storage);
  await read(40);
  await selectTab('B');
  assert.deepEqual(storage.writes, [['A', 40]]);
  await recorder.destroy();
  assert.equal(unregistered(), 1);
});

test('reading time that failed to save is kept and saved with the next write', async () => {
  const storage = readingTimeStorage(); const errors: unknown[] = [];
  const set = storage.set; let failures = 1;
  storage.set = async (item, key, value) => { if (failures-- > 0) throw new Error('database'); return set(item, key, value); };
  const { recorder, read, select } = await recorderFixture(storage, (_message, error) => errors.push(error));
  await read(40);
  select('B'); await read(20);
  assert.equal(errors.length, 1); assert.deepEqual(storage.writes, []);
  await read(20);
  assert.deepEqual(storage.writes, [['A', 40]]);
  await recorder.destroy();
  assert.deepEqual(storage.writes, [['A', 40], ['B', 40]]);
});

test('reading time added while an earlier save is still being written is saved later', async () => {
  const storage = readingTimeStorage(); const set = storage.set; const slow = deferred<void>();
  storage.set = async (item, key, value) => { await set(item, key, value); if (storage.writes.length === 1) await slow.promise; };
  const { recorder, read, fire } = await recorderFixture(storage);
  await read(40); const saving = fire('deactivate');
  fire('activate'); await read(20);
  slow.resolve(); await saving;
  await recorder.destroy();
  assert.deepEqual(storage.writes, [['A', 40], ['A', 60]]);
});

test('a timer saving while migration creates a note adds its seconds to the imported total', async () => {
  const { storage, releaseSaves, created } = await noteStorageFixture({ holdSaves: true });
  const { recorder, read, fire } = await recorderFixture(storage);
  const entry = { item: { key: 'A' }, record: { page: 8, data: { 0: 3600, 4: 10 } } };
  const migrating = storage.importReadingTime([entry]);
  await nextTurn();
  assert.equal(created(), 1);
  await read(20);
  const saving = fire('deactivate');
  await nextTurn();
  releaseSaves();
  assert.equal((await migrating).imported[0], entry);
  await nextTurn();
  releaseSaves();
  assert.equal(await saving, true);
  assert.equal(created(), 1);
  const saved = storage.get(entry.item, 'readingTime');
  assert.equal(saved.page, 8);
  assert.deepEqual({ ...saved.data }, { 0: 3620, 4: 10 });
  await recorder.destroy();
});

test('a timer adds to the note found by rescanning after sync changes its key in place', async () => {
  const { storage, sync, created } = await noteStorageFixture();
  const note = sync('A', { readingTime: { page: 2, data: { 0: 100 } } });
  assert.equal(storage.get({ key: 'A' }, 'readingTime').data[0], 100);
  await nextTurn();
  note.setNote('B\n{"other":7,"readingTime":{"page":2,"data":{"0":3600}}}');
  const { recorder, read, select } = await recorderFixture(storage);
  select('B');
  await read(20);
  await recorder.destroy();
  assert.equal(created(), 0);
  assert.deepEqual(JSON.parse(note.note.split('\n')[1]), { other: 7, readingTime: { page: 3, data: { 0: 3620 } } });
});

test('a declined note update rolls back before the next timer and can retry its own seconds', async () => {
  const { storage, sync } = await noteStorageFixture();
  const note = sync('A', { readingTime: { page: 3, data: { 0: 3600 } } });
  let attempts = 0;
  Object.assign(note, { saveTx: async () => ++attempts > 1 });
  const errors: unknown[] = [];
  const left = await recorderFixture(storage, (_message, error) => errors.push(error));
  const right = await recorderFixture(storage);
  await left.read(40);
  await right.read(20);
  assert.deepEqual(await Promise.all([left.fire('deactivate'), right.fire('deactivate')]), [false, true]);
  assert.equal(errors.length, 1);
  assert.equal(storage.get({ key: 'A' }, 'readingTime').data[0], 3620);
  await left.recorder.destroy();
  await right.recorder.destroy();
  assert.equal(storage.get({ key: 'A' }, 'readingTime').data[0], 3660);
});

test('a migration waits for both windows and closing one cannot discard the other window’s reading time', async () => {
  const { storage } = await noteStorageFixture();
  const blocked = deferred<void>();
  const original = storage.createNoteItem.bind(storage);
  storage.createNoteItem = async text => { await blocked.promise; return original(text); };
  const imports: object[] = [];
  storage.importReadingTime = async () => {
    imports.push({ ...storage.get({ key: 'shared' }, 'readingTime').data });
    return { imported: [], failed: 0 };
  };
  const api = { storage };
  const reader = (pageNumber: number) => ({ _item: { parentItem: { key: 'shared' } }, _internalReader: { _lastView: {
    _iframeWindow: { PDFViewerApplication: { pagesCount: 2, pdfViewer: { _location: { pageNumber } } } }
  } } });
  const readers = [reader(1), reader(2)];
  const ctx = await load({ addon: { api }, getPref: () => 20, isReadingProgressRecordingEnabled: () => true,
    registerNotify: () => () => {}, ztoolkit: { log: assert.fail },
    Zotero: { Reader: { getByTabID: id => readers[id] } } },
    'upstream/features/reader/record.ts', 'upstream/app/mainWindowFeatures.ts', 'upstream/features/workspace/prompt.ts');
  const feature = ctx.createStandardFeatures().find(f => f.id === 'reading-time-recorder');
  const open = selectedID => {
    let tick, deactivate;
    const win = { Zotero_Tabs: { selectedID }, setInterval(fn) { tick = fn; return 1; }, clearInterval() {},
      addEventListener(type, fn) { if (type === 'deactivate') deactivate = fn; }, removeEventListener() {} };
    const stop = feature.start({ addon: { api }, window: win });
    return { tick: () => tick(), deactivate: () => deactivate(), stop };
  };
  const left = open(0), right = open(1);
  const importLegacy = () => ctx.migrateReadingTime({ getNotes: () => [] }, () => {});
  await left.tick(); await right.tick();
  const saving = right.deactivate();
  const migrating = importLegacy();
  await nextTurn();
  assert.deepEqual(imports, []);
  blocked.resolve(); await saving; await migrating;
  assert.deepEqual(imports, [{ 0: 20, 1: 20 }]);
  await right.stop();
  await left.tick(); await importLegacy();
  assert.deepEqual(imports, [{ 0: 20, 1: 20 }, { 0: 40, 1: 20 }]);
  await left.stop();
  assert.equal(ctx.addon.api.readingRecorders, undefined);
});

test('field dragging uses one frame per burst, releases document listeners and cancels animations on cleanup', async () => {
  const dom = domFixture(); const parent = new dom.Element(), input = new dom.Element('input');
  parent.append(input); input.value = 'a, b, c';
  const ctx = await load({ getElements: nodes => Array.from(nodes) }, 'upstream/features/item-tree/columnFieldPicker.ts');
  const stop = ctx.mountColumnFieldPicker(input, {
    sourcePrefKey: 'source', selectLabel: 'Fields', getOptions: () => ['a', 'b', 'c'].map(value => ({ value, description: value }))
  });
  const picker = parent.querySelector('.style-column-field-picker');
  assert.equal(dom.host.listeners.get('mousemove')?.size || 0, 0);
  picker.fire('mousedown', { button: 0, target: picker.querySelector('.field-chip-label'), clientX: 5, clientY: 5 });
  assert.equal(dom.host.listeners.get('mousemove')!.size, 1);
  for (let i = 0; i < 100; i++) dom.host.fire('mousemove', { clientX: 300 + i, clientY: 5, preventDefault() {} });
  assert.equal(dom.frames.size, 1); dom.frame(); assert.ok(dom.animationCount > 0);
  dom.host.fire('mouseup'); assert.equal(dom.host.listeners.get('mousemove')!.size, 0);
  assert.equal(input.value, 'b, c, a');
  picker.fire('mousedown', { button: 0, target: picker.querySelector('.field-chip-label'), clientX: 5, clientY: 5 });
  dom.host.fire('mousemove', { clientX: 300, clientY: 5, preventDefault() {} });
  assert.equal(dom.frames.size, 1);
  stop(); stop(); await settle();
  assert.equal(dom.frames.size, 0); assert.equal(dom.cancelledAnimations, dom.animationCount);
  assert.ok([...dom.host.listeners.values()].every(listeners => listeners.size === 0));
  assert.equal(parent.children.length, 1); assert.equal(input.hidden, false);
});

test('preference teardown removes observers and manual-journal callbacks and permits a clean remount', async () => {
  const dom = domFixture(); const container = new dom.Element(), heading = new dom.Element('h1'); container.append(heading);
  const win: any = new dom.Element('window'); win.document = dom.document; dom.document.defaultView = win;
  dom.document.querySelector = selector => selector === '#stylepersonal-settings' ? container : null;
  const observers = new Map(); let nextObserver = 0;
  const addon = { data: {}, api: {} };
  const ctx = await load({ addon, config: { prefsPrefix: 'extensions.zotero.stylepersonal' },
    getPref: () => undefined, getString: testGetString, getErrorMessage: testGetErrorMessage, getPreferenceOptionLabel: testGetPreferenceOptionLabel, spSelectOptions() {}, spReadManualRanks: () => ({}), spManualRankFields: [],
    spElement: (doc, tag, parent, text) => { const element = doc.createElement(tag); element.textContent = text; parent?.append(element); return element; },
    spFeatureGroups: ['journals', 'graph', 'reader', 'columns'].map(id => [id, `ui-group-${id}`]),
    spFeatureDefinitions: [['manualJournalRanks', 'journals', 'ui-feature-manualJournalRanks']],
    readDefaultPreferences: () => new Map([['extensions.zotero.stylepersonal.enable', true]]),
    Zotero: { Prefs: { registerObserver(key, callback) { observers.set(++nextObserver, callback); return nextObserver; }, unregisterObserver(id) { observers.delete(id); } } } },
    'core/settingsSchema.ts', 'app/ui.ts', 'app/settingControls.ts', 'upstream/features/preferences/preferenceWindow.ts', 'app/manualRanks.ts', 'app/preferences.ts');
  await ctx.registerPrefsScripts(win); const count = observers.size;
  assert.ok(count > 0); assert.equal(typeof ctx.addon.api.openManualJournal, 'function');
  ctx.addon.data.prefs.release();
  assert.equal(observers.size, 0); assert.equal(ctx.addon.api.openManualJournal, undefined);
  assert.deepEqual(container.children, [heading]); assert.equal(container.dataset.loaded, undefined);
  assert.equal(win.listeners.get('unload').size, 0);
  await ctx.registerPrefsScripts(win); assert.equal(observers.size, count); ctx.addon.data.prefs.release();
});
