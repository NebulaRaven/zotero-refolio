import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { testGetString } from './localization.ts';
import { domFixture } from './dom-fixture.ts';
import { script } from './source.mts';

const upstream = new URL('../src/upstream/', import.meta.url);
const source = Promise.all(['features/reader/readerResourceLifecycle.ts', 'utils/reader.ts', 'platform/zotero/menu.ts', 'features/reader/PDFStyles.ts']
  .map(name => script(new URL(name, upstream)))).then(parts => parts.join('\n'));

const settle = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
const green = { name: 'Green', selected: true, color: '#e8ede4' }, dark = { name: 'Dark', selected: false, css: 'canvas { filter: invert(1); }' };

class Node extends domFixture().Element {
  declare children: Node[];
  id = '';
  innerHTML = '';
  openPopup() {}
  matches(selector: string) {
    return selector.split(',').some(part => part.trim().split(' ').at(-1)!.match(/[.#]?[\w-]+/g)!
      .every(name => name.startsWith('#') ? this.id === name.slice(1) : super.matches(name)));
  }
}

async function pdfStyles(saved: object[] | string, readerCount = 1) {
  let pref = typeof saved === 'string' ? saved : JSON.stringify(saved);
  const readers: any[] = [], writes: string[] = [], timers: Array<() => void> = [];
  let renderToolbar: (event: { reader: object }) => Promise<void> = async () => {};
  let dialog: { data: any; close: (button: string) => Promise<void> } | undefined;
  /** The page of one PDF view; `color` is what the installed patch paints the paper with. */
  const viewer = () => {
    const head = new Node('head'), win: any = { document: { head }, refreshed: 0, color: '',
      eval(code: string) { win.color = /const state = \{[^}]*color: "(.*?)"/.exec(code)?.[1] ?? ''; } };
    win.PDFViewerApplication = { pdfViewer: { refresh() { win.refreshed++; } } };
    return win;
  };
  const addReader = (toolbar = true) => {
    const root = new Node('body'), observers: Array<(mutations: object[]) => void> = [];
    const pane = (id: string) => { const node = new Node('div'); node.id = id; root.append(node); return node; };
    const primary = pane('primary-view'), secondary = pane('secondary-view'), tools = new Node('div');
    tools.classList.add('center', 'tools');
    if (toolbar) root.append(tools);
    const win = { document: root, wrappedJSObject: { document: root }, MutationObserver: class { constructor(callback: (mutations: object[]) => void) { observers.push(callback); } observe() {} disconnect() {} } };
    const reader: any = { _iframeWindow: win, _internalReader: { _primaryView: { _iframeWindow: viewer() } }, _popupset: new Node('popupset') };
    const show = (container: Node, key: '_primaryView' | '_secondaryView') => {
      const iframe = new Node('iframe');
      container.replaceChildren(iframe);
      for (const observer of observers) observer([{ addedNodes: [iframe] }]);
      reader._internalReader[key] = { _iframeWindow: viewer() };
      iframe.fire('load');
      return reader._internalReader[key]._iframeWindow;
    };
    readers.push(Object.assign(reader, { root, reload: () => show(primary, '_primaryView'), split: () => show(secondary, '_secondaryView'), get page() { return reader._internalReader._primaryView._iframeWindow; } }));
    return reader;
  };
  for (let i = 0; i < readerCount; i++) addReader();
  const ctx: vm.Context = {
    config: { addonID: 'test', addonName: 'Test' }, getString: testGetString, document: new Node('document'),
    getPref: () => pref, setPref: (_key: string, value: string) => { pref = value; writes.push(value); },
    registerNotify: () => () => {},
    getTimers: () => ({ clearTimeout() {}, setTimeout: (callback: () => void) => timers.push(callback) }),
    Zotero: { Promise: { delay: settle }, Reader: { _readers: readers, registerEventListener: (_type: string, handler: typeof renderToolbar) => { renderToolbar = handler; }, unregisterEventListener() {} } },
    ztoolkit: {
      log() {},
      UI: { appendElement: (props: any, parent: Node) => {
        const node = new Node(props.tag);
        node.id = props.id ?? '';
        node.classList.add(...props.classList ?? []);
        for (const [key, value] of Object.entries(props.attributes ?? {})) node.setAttribute(key, String(value));
        return parent.appendChild(Object.assign(node, props.properties));
      } },
      ProgressWindow: class { createLine() { return this; } show() {} },
      Dialog: class {
        setDialogData(data: any) { dialog = { data, close: async () => {} }; return this; }
        addCell() { return this; }
        addButton() { return this; }
        open() {
          let resolve!: () => void;
          dialog!.data.unloadLock = { promise: new Promise<void>(done => { resolve = done; }) };
          dialog!.close = async button => { dialog!.data._lastButtonId = button; resolve(); await settle(); };
        }
      }
    }
  };
  vm.runInNewContext(await source, ctx);
  const feature = new ctx.PDFStyles();
  await settle();
  return {
    feature, readers, writes, addReader, renderToolbar: (reader: object) => renderToolbar({ reader }),
    get saved() { return JSON.parse(pref); },
    save(styles: object[]) { pref = JSON.stringify(styles); },
    menu(reader: any): Node[] { reader.root.querySelector('.pdf-styles').fire('click'); return reader._popupset.children[0].children; },
    async edit(reader: any, index: number) {
      this.menu(reader)[index].fire('mousedown');
      timers.at(-1)!();
      return dialog!;
    }
  };
}

test('readers that are already open get the style and the button, whichever tab is selected', async () => {
  const f = await pdfStyles([green], 2);
  for (const reader of f.readers) {
    assert.equal(reader.page.color, '#e8ede4');
    assert.equal(reader.page.refreshed, 1);
    assert.equal(reader.root.querySelectorAll('.pdf-styles').length, 1);
  }
  await f.renderToolbar(f.readers[0]);
  assert.equal(f.readers[0].page.refreshed, 1);
  assert.equal(f.readers[0].root.querySelectorAll('.pdf-styles').length, 1);
  f.feature.destroy();
  assert.equal(f.readers[0].root.querySelectorAll('.pdf-styles').length, 0);
});

test('a reader still starting gets its button once the toolbar is there', async () => {
  const f = await pdfStyles([green], 0);
  const reader = f.addReader(false);
  await f.renderToolbar(reader);
  assert.equal(reader.page.color, '#e8ede4');
  const tools = new Node('div');
  tools.classList.add('center', 'tools');
  reader.root.append(tools);
  await f.renderToolbar(reader);
  assert.equal(tools.children.length, 1);
});

test('reloading the PDF and splitting the view style the new pages', async () => {
  const f = await pdfStyles([{ ...dark, selected: true }]);
  const [reader] = f.readers;
  assert.equal(reader.page.document.head.children[0].innerHTML, dark.css);
  assert.equal(reader.reload().document.head.children[0].innerHTML, dark.css);
  assert.equal(reader.split().document.head.children.length, 1);
});

test('choosing a style in the menu applies to every reader, and choosing it again removes it', async () => {
  const f = await pdfStyles([green, dark], 2);
  f.menu(f.readers[0])[1].fire('command');
  assert.deepEqual(f.saved.map((style: { selected: boolean }) => style.selected), [false, true]);
  for (const { page } of f.readers) assert.deepEqual([page.color, page.document.head.children.length], ['', 1]);
  f.readers[0]._popupset.children[0].fire('popuphidden', { target: f.readers[0]._popupset.children[0] });
  f.menu(f.readers[0])[1].fire('command');
  assert.deepEqual(f.saved.map((style: { selected: boolean }) => style.selected), [false, false]);
  for (const { page } of f.readers) assert.equal(page.document.head.children.length, 0);
});

test('a list without colours is kept, and only a missing or unreadable one falls back to the default styles', async () => {
  const labels = (nodes: Node[]) => nodes.map(node => node.getAttribute('label')).slice(0, -1);
  const f = await pdfStyles([dark]);
  assert.deepEqual(labels(f.menu(f.readers[0])), ['Dark']);
  for (const broken of ['', '[]', '{', '{}']) {
    const other = await pdfStyles(broken);
    assert.equal(labels(other.menu(other.readers[0])).length, 8);
  }
});

test('the style dialog changes only its own style in the list as it is when the dialog closes', async () => {
  const f = await pdfStyles([green, dark]);
  const [reader] = f.readers;
  const cancelled = await f.edit(reader, 0);
  assert.equal(reader._popupset.children.length, 0);
  f.save([{ ...green, selected: false }, dark]);
  await cancelled.close('cancel');
  assert.deepEqual(f.writes, []);
  const updated = await f.edit(reader, 0);
  f.save([dark, green]);
  updated.data.color = '#c8edcc';
  await updated.close('addUpdate');
  assert.deepEqual(f.saved, [dark, { ...green, color: '#c8edcc' }]);
  assert.equal(reader.page.color, '#c8edcc');
  await (await f.edit(reader, 1)).close('remove');
  assert.deepEqual(f.saved, [dark]);
  assert.equal(reader.page.color, '');
});
