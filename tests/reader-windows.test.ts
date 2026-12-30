import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { testGetString } from './localization.ts';
import { script } from './source.mts';

const upstream = new URL('../src/upstream/', import.meta.url);
const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value));

/** Tabs that behave like the host's for opening, closing and moving; `items` are item ids, 0 is the library. */
function tabWindow(...items: number[]) {
  const list = items.map(itemID => ({ id: `tab-${itemID}`, itemID }));
  const win: any = { closed: false, Zotero_Tabs: {
    selectedID: list.at(-1)!.id,
    get selectedType() { return this.selectedID === 'tab-0' ? 'library' : 'reader'; },
    _getTab: (id: string) => ({ tabIndex: list.findIndex(tab => tab.id === id) }),
    getTabIDByItemID: (itemID: number) => list.find(tab => tab.itemID === itemID)?.id,
    close(id: string) { list.splice(this._getTab(id).tabIndex, 1); win.closed = !list.length; },
    move(id: string, index: number) { const { tabIndex } = this._getTab(id); if (tabIndex >= 0) list.splice(index, 0, ...list.splice(tabIndex, 1)); }
  } };
  win.open = (itemID: number) => { if (!win.Zotero_Tabs.getTabIDByItemID(itemID)) list.push({ id: `tab-${itemID}`, itemID }); win.Zotero_Tabs.selectedID = `tab-${itemID}`; };
  win.items = () => list.map(tab => tab.itemID);
  return win;
}

async function versionMenu(reader: any, main: any) {
  let toolbar!: (event: object) => void, click!: () => Promise<void>, children!: any[];
  const opened: any[] = [];
  const attachments = [2, 3].map(id => ({ id, getDisplayTitle: () => `File ${id}`, isPDFAttachment: () => true, fileExists: async () => true }));
  Object.assign(reader, { _item: { id: 2, parentItem: { getAttachments: () => [2, 3] } } });
  const ctx: vm.Context = {
    config: { addonID: 'test', addonRef: 'test' }, getString: testGetString, registerNotify: () => () => {},
    removeElementsExcept() {}, getReaderInstances: () => [], takeStaleOwnedEntries: () => [], unregisterReaderEventListenersByPluginID() {},
    buildMenuPopup: (_position: object, items: any[]) => { children = items; },
    getTimers: () => ({ setTimeout() {}, clearTimeout() {} }), Zotero_Tabs: main.Zotero_Tabs,
    ztoolkit: { UI: { appendElement: (props: any) => { click = props.listeners[0].listener; return { querySelector: () => ({}) }; } } },
    Zotero: { Items: { getAsync: async (id: number) => attachments.find(item => item.id === id) }, Reader: {
      registerEventListener: (_type: string, handler: typeof toolbar) => { toolbar = handler; }, getByTabID: () => undefined,
      open: async (itemID: number, _location: unknown, options: any = {}) => {
        assert.ok(!reader._window.closed, 'the reader window is still open');
        opened.push([itemID, options.openInWindow === true]);
        if (!options.openInWindow) (options.window ?? main).open(itemID);
      }
    } }
  };
  vm.runInNewContext(await script(new URL('features/reader/reader.ts', upstream), 'registerAttachmentVersionSwitch'), ctx);
  ctx.registerAttachmentVersionSwitch();
  toolbar({ reader, doc: { querySelector: () => ({ contains: () => true }), querySelectorAll: () => [] } });
  await click();
  return { opened, checked: children.map(item => item.attributes.checked), choose: (index: number) => children[index].listeners[0].listener() };
}

test('switching the attachment version replaces the tab of its own reader, in its own window', async () => {
  const main = tabWindow(0, 1, 2, 5);
  const reader = { tabID: 'tab-2', _window: main, close() { main.Zotero_Tabs.close('tab-2'); } };
  const menu = await versionMenu(reader, main);
  assert.deepEqual(plain(menu.checked), ['true', null]);
  await menu.choose(0);
  assert.deepEqual(menu.opened, []);
  await menu.choose(1);
  assert.deepEqual(main.items(), [0, 1, 3, 5]);

  const library = tabWindow(0, 5), own = tabWindow(2);
  const alone = await versionMenu({ tabID: 'tab-2', _window: own, close() { own.Zotero_Tabs.close('tab-2'); } }, library);
  await alone.choose(1);
  assert.deepEqual([library.items(), own.items(), own.closed], [[0, 5], [3], false]);
});

test('switching the attachment version in a Zotero 10 reader window opens another reader window', async () => {
  const main = tabWindow(0, 5), own = { closed: false };
  const menu = await versionMenu({ _window: own, close() { own.closed = true; } }, main);
  await menu.choose(1);
  assert.deepEqual([menu.opened, own.closed, main.items()], [[[3, true]], true, [0, 5]]);
});

async function sidebars(libraryViews: object[] = []) {
  const handlers: Array<(event: object) => void> = [], readers: any[] = [];
  const splitters = new Map<object, string>();
  const splitter = (view: object) => ({ getAttribute: () => splitters.get(view) ?? '', setAttribute: (_name: string, state: string) => splitters.set(view, state) });
  const ctx: vm.Context = {
    config: { addonRef: 'test' }, document: { querySelector: () => null }, getString: testGetString, getPref: () => '', shouldIgnoreSidebarShortcut: () => false,
    registerShortcut: (_key: string, handler: (event: object) => void) => { handlers.push(handler); return () => {}; },
    Zotero: { Reader: { _readers: readers, getByTabID: (id: string) => readers.find(reader => reader.tabID === id) } }
  };
  vm.runInNewContext(await script(new URL('utils/reader.ts', upstream)), ctx);
  vm.runInNewContext(await script(new URL('features/reader/toggleSidebar.ts', upstream)), ctx);
  for (const view of libraryViews) Object.assign(view, { getElement: () => splitter(view) });
  ctx.registerSidebarShortcuts();
  const addReader = (win: object, tabID?: string) => {
    const reader = { tabID, _window: win, toggled: 0, _iframeWindow: { document: { querySelector: () => ({ click: () => reader.toggled++ }) } } };
    readers.push(reader);
    return reader;
  };
  const press = (side: 'left' | 'right', topChromeWindow: object) => {
    handlers[side === 'left' ? 0 : 1]({ view: { browsingContext: { topChromeWindow } } });
  };
  return { addReader, press, state: (view: object) => splitters.get(view) ?? '' };
}

const contextPane = () => ({ toggled: 0, togglePane() { this.toggled++; } });

test('the sidebar shortcuts act in the window where they are pressed, with or without a library tab', async () => {
  const views = [{}, {}];
  const f = await sidebars(views);
  const windows = views.map(libraryView => ({ ...tabWindow(0), ZoteroPane: { libraryView }, ZoteroContextPane: contextPane() }));
  f.press('left', windows[1]);
  assert.deepEqual(views.map(f.state), ['', 'collapsed']);
  const own = { ...tabWindow(2), ZoteroPane: {}, ZoteroContextPane: contextPane() }, reader = f.addReader(own, 'tab-2');
  f.press('left', own);
  f.press('right', own);
  assert.deepEqual([reader.toggled, own.ZoteroContextPane.toggled], [1, 1]);
  assert.deepEqual(views.map(f.state), ['', 'collapsed']);
});

test('in a note tab the right shortcut toggles the context pane and the left one does nothing', async () => {
  const view = {}, f = await sidebars([view]);
  const win = { ...tabWindow(0, 7), ZoteroPane: { libraryView: view }, ZoteroContextPane: contextPane() };
  f.press('right', win);
  f.press('left', win);
  assert.equal(win.ZoteroContextPane.toggled, 1);
  assert.equal(f.state(view), '');
});

test('in a Zotero 10 reader window the left shortcut toggles its reader sidebar', async () => {
  const f = await sidebars();
  const own = {}, reader = f.addReader(own);
  f.press('left', own);
  f.press('right', own);
  assert.equal(reader.toggled, 1);
});

test('the version menu opens in the top window of its button, whose reader page hides the way there', async () => {
  const opened: object[] = [], popupset = { id: 'popupset' };
  const top = { document: { querySelectorAll: () => [], querySelector: () => popupset, documentElement: { getBoundingClientRect: () => ({ bottom: 0 }) } } };
  const button = { ownerDocument: { defaultView: { browsingContext: { topChromeWindow: top } } } };
  // The host hands the toolbar over without Xrays, so page scripts see no browsingContext.
  const waived = { ownerDocument: { defaultView: {} } };
  const ctx: vm.Context = { config: { addonRef: 'test' }, window: { get document() { return assert.fail('The menu opened in the active window'); } },
    Components: { utils: { unwaiveXrays: (node: object) => node === waived ? button : node } },
    ztoolkit: { UI: { appendElement: (_props: object, parent: object) => ({ parent, addEventListener() {}, getBoundingClientRect: () => ({ bottom: 0 }), openPopup(anchor: object) { opened.push(parent, anchor); } }) } } };
  vm.runInNewContext(await script(new URL('platform/zotero/menu.ts', upstream)), ctx);
  ctx.buildMenuPopup({ node: waived }, []);
  assert.deepEqual(opened, [popupset, waived]);
});
