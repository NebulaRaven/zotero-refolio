import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { testGetString } from './localization.ts';
import { script } from './source.mts';

const source = script(new URL('../src/upstream/features/reader/fulltextTranslate.ts', import.meta.url));

interface Setup {
  pages?: number | Error;
  text?: string;
  markdown?: string;
  cached?: Record<string, unknown>;
  translate?: ((text: string) => Promise<{ status: string; result: string }>) | null;
  image?: string;
}

async function command({ pages = 3, text = '', markdown = 'A paragraph.', cached = {}, translate = async text => ({ status: 'success', result: `<${text}>` }), image = '' }: Setup = {}) {
  let run!: (palette: object) => Promise<void>, toggle!: { when(): boolean; callback(palette: object): Promise<void> };
  const cache: Record<string, unknown> = { ...cached }, ranges: string[] = [], alerts: string[] = [], shown: string[] = [];
  const snapshots: any[] = [], opened: unknown[] = [], written: string[] = [];
  const node = () => ({ isConnected: true, style: {}, innerHTML: '', appendChild() {}, scrollBy() {} });
  const response = (body: object | string, ok = true) => ({ ok, status: 200, json: async () => body, text: async () => body });
  const ctx: vm.Context = {
    URL, AbortController, unescape, encodeURIComponent,
    config: { addonID: 'test', addonRef: 'test' }, addon: { data: { env: 'production' } }, getString: testGetString,
    LocalStorage: class { lock = { promise: Promise.resolve() }; get = (_item: object, key: string) => cache[key]; async set(_item: object, key: string, value: unknown) { cache[key] = value; } },
    ztoolkit: {
      log() {}, Prompt: { register: ([first, second]: any[]) => { run = first.callback; toggle = second; } },
      UI: { appendElement: (props: any) => { shown.push(props.properties.innerHTML); return node(); } }
    },
    document: { createElement: node },
    window: {
      Uint8Array, btoa, alert: () => assert.fail('The message belongs to the window of the palette'),
      fetch: async (url: string, options?: { body?: string }) => {
        if (url.endsWith('/parse/file')) {
          ranges.push(JSON.parse(options!.body!).page_range);
          return response({ code: 0, data: { task_id: 'task-0001', file_url: 'upload:' } });
        }
        if (url.includes('/parse/')) return response({ data: { state: 'done', markdown_url: 'markdown:' } });
        if (url === 'markdown:') return response(markdown);
        if (url.includes('codecogs')) return response(image, !!image);
        return response('');
      }
    },
    getTimers: () => ({ clearTimeout() {}, setTimeout: (callback: () => void) => { queueMicrotask(callback); return 1; } }), getReaderViewWindow: (view: any) => view._iframeWindow,
    IOUtils: { read: async () => new Uint8Array() }, PathUtils: { join: (...parts: string[]) => parts.join('/') },
    buildMicrosoftTranslationRequest: () => ({ url: 'microsoft:', body: '' }), parseMicrosoftTranslationResponse: () => undefined,
    Services: { wm: { getMostRecentWindow: () => owner } },
    Zotero: {
      Prefs: { get: () => undefined }, HTTP: { request: async () => ({ status: 500 }) },
      PDFTranslate: translate && { api: { translate } },
      PDFWorker: { getFullText: async (_id: number, maxPages: number) => { assert.equal(maxPages, 1); if (pages instanceof Error) throw pages; return { text: '', totalPages: pages }; } },
      Items: { getAsync: async (id: number) => items.find(item => item.id === id) },
      File: { putContentsAsync: async (_path: string, content: string) => { written.push(content); } },
      Attachments: {
        importFromSnapshotContent: async (options: object) => snapshot(options),
        createTemporaryStorageDirectory: async () => ({ path: 'tmp' }),
        createURLAttachmentFromTemporaryStorageDirectory: async (options: object) => snapshot({ ...options, snapshotContent: written.at(-1) })
      },
      Reader: { open: (id: number) => opened.push(id), getByTabID: (id: string) => readers.get(id) }
    }
  };
  /** The window of the palette; the globals of the plugin may point at another one. */
  const owner: any = { alert: (message: string) => alerts.push(message), Zotero_Tabs: { selectedID: 'zotero-pane', selectedIsLibrary: true, selectedType: 'library' } };
  const readers = new Map<string, any>();
  const snapshot = (options: object) => { snapshots.push(options); return { id: 99, addTag() {} }; };
  const paper: any = { id: 1, isRegularItem: () => true, getField: () => 'Paper & <i>title</i>', getBestAttachment: async () => pdf };
  const attachment = (id: number, extra: object) => ({ id, isRegularItem: () => false, isPDFAttachment: () => true, getFilePathAsync: async () => 'C:/file.pdf',
    getField: () => 'File title', getBestAttachment: () => { throw new Error('getBestAttachment() can only be called on regular items'); }, getCollections: () => [7], libraryID: 4, attachmentText: Promise.resolve(text), ...extra });
  const pdf = attachment(2, { parentID: 1, parentItem: paper });
  const standalone = attachment(3, {});
  const page = attachment(4, { isPDFAttachment: () => false });
  const items = [paper, pdf, standalone, page];
  vm.runInNewContext(await source, ctx);
  const feature = new ctx.FulltextTranslate(), promptNode = { ownerDocument: { defaultView: owner } };
  return {
    feature, cache, ranges, alerts, shown, snapshots, opened, paper, pdf, standalone, page,
    async run(item: object | undefined) {
      owner.ZoteroPane = { getSelectedItems: () => item ? [item] : [] };
      let containers = 0;
      await run({ promptNode, createCommandsContainer: () => { containers++; return node(); }, exit() {} });
      return containers;
    },
    /** Show an attachment in a reader tab of the window. */
    read(item: object, tags: string[] = []) {
      const attributes = new Map<string, string>();
      const body = { getAttribute: (name: string) => attributes.get(name) ?? null, setAttribute: (name: string, value: string) => attributes.set(name, value), removeAttribute: (name: string) => attributes.delete(name) };
      readers.set('reader', { _item: { ...item, getTags: () => tags.map(tag => ({ tag })) }, _internalReader: { _primaryView: { _iframeWindow: { document: { querySelector: () => body } } } } });
      owner.Zotero_Tabs = { selectedID: 'reader', selectedIsLibrary: false, selectedType: 'reader' };
      return attributes;
    },
    toggle: () => toggle.when() && toggle.callback({ promptNode })
  };
}

test('every page is requested when the text layer holds fewer page breaks than the file has pages', async () => {
  const f = await command({ pages: 45, text: '' });
  await f.run(f.paper);
  assert.deepEqual(f.ranges, ['1-20', '21-40', '41-45']);
  assert.equal(f.cache['mineru-pages'], 45);
  assert.equal(f.snapshots.length, 1);
});

test('a PDF whose pages cannot be counted falls back to twenty pages', async () => {
  const f = await command({ pages: new Error('damaged') });
  await f.run(f.paper);
  assert.deepEqual(f.ranges, ['1-20']);
});

test('a cached parse is reused only when it covers the whole file', async () => {
  for (const [cached, text, requested] of [
    [{ 'mineru-md': 'Cached.', 'mineru-pages': 3 }, '', []],
    [{ 'mineru-md': 'Cached.', 'mineru-pages': 2 }, '', ['1-3']],
    // Entries saved without a page count.
    [{ 'mineru-md': 'Cached.' }, 'one\n\ntwo\n\nthree', []],
    [{ 'mineru-md': 'Cached.' }, 'one', ['1-3']]
  ] as const) {
    const f = await command({ pages: 3, cached, text });
    await f.run(f.paper);
    assert.deepEqual(f.ranges, requested);
    assert.equal(f.snapshots.length, 1);
  }
});

test('a selected attachment is translated itself, with its own title and place when it has no parent item', async () => {
  const f = await command();
  await f.run(f.pdf);
  assert.equal(f.snapshots[0].parentItemID, 1);
  assert.equal(f.snapshots[0].title, 'Paper & <i>title</i>');
  assert.match(f.shown[0], /Paper &amp; &lt;i&gt;title/);
  await f.run(f.standalone);
  const { title, parentItemID, libraryID, collections } = f.snapshots[1];
  assert.deepEqual([title, parentItemID, libraryID, collections], ['File title', undefined, 4, [7]]);
  assert.match(f.snapshots[1].snapshotContent, /A paragraph\./);
});

test('from a window that shows a reader the open PDF is translated, not the paper selected in the library', async () => {
  const f = await command();
  f.read(f.standalone);
  await f.run(f.paper);
  assert.deepEqual(f.snapshots.map(({ title }) => title), ['File title']);
});

test('showing the original acts on the reader in the window of the palette', async () => {
  const f = await command();
  assert.equal(await f.toggle(), false);
  f.read(f.page); assert.equal(await f.toggle(), false);
  const attributes = f.read(f.page, ['全文翻译']);
  await f.toggle(); assert.equal(attributes.get('original'), 'true');
  await f.toggle(); assert.equal(attributes.size, 0);
});

test('without a PDF or a translation plugin the command says so before anything is uploaded', async () => {
  const f = await command();
  for (const item of [undefined, f.page]) assert.equal(await f.run(item), 0);
  assert.deepEqual(f.alerts, Array(2).fill(testGetString('fulltext-translate-no-pdf')));
  const missing = await command({ translate: null });
  assert.equal(await missing.run(missing.paper), 0);
  assert.deepEqual(missing.alerts, [testGetString('fulltext-translate-missing-plugin')]);
  assert.deepEqual([...f.ranges, ...missing.ranges], []);
});

test('no snapshot is made when nothing could be translated, and one is when some of it could', async () => {
  const markdown = '# A title\n\nFirst paragraph.\n\nSecond paragraph.';
  const none = await command({ markdown, translate: async () => { throw new Error('offline'); } });
  await none.run(none.paper);
  assert.equal(none.snapshots.length, 0);
  assert.ok(none.shown.at(-1)!.includes(testGetString('ui-translation-failed')));
  const some = await command({ markdown, translate: async text => text.startsWith('First') ? { status: 'success', result: 'Erster Absatz.' } : { status: 'fail', result: '' } });
  await some.run(some.paper);
  assert.match(some.snapshots[0].snapshotContent, /Erster Absatz\./);
  assert.ok(some.snapshots[0].snapshotContent.includes(testGetString('fulltext-translation-failed-original', { args: { text: 'Second paragraph.' } })));
});

test('formulas without an image show their source, and escaped dollar amounts stay text', async () => {
  const markdown = 'It costs \\$5 or \\$10, and $a<b$ holds.\n\n$$x \\$ < y$$';
  const texts: string[] = [];
  const translate = async (text: string) => { texts.push(text); return { status: 'success', result: text }; };
  const f = await command({ markdown, translate });
  await f.run(f.paper);
  assert.deepEqual(texts, ['It costs $5 or $10, and  MTHZ0Z  holds.']);
  const { snapshotContent } = f.snapshots[0];
  assert.match(snapshotContent, /\$a&lt;b\$/);
  assert.match(snapshotContent, /\$\$x \\\$ &lt; y\$\$/);
  assert.doesNotMatch(snapshotContent, /src=""/);
  const drawn = await command({ markdown, translate, image: '<svg/></svg>' });
  await drawn.run(drawn.paper);
  assert.equal(drawn.snapshots[0].snapshotContent.match(/<img src="data:image/g).length, 4);
});

test('formulas escaped in an HTML table are decoded once', async () => {
  const f = await command({ markdown: '<table><tr><td>$p &lt; 0.05$</td></tr></table>\n\nA paragraph.' });
  await f.run(f.paper);
  assert.match(f.snapshots[0].snapshotContent, /<td> \$p &lt; 0\.05\$ <\/td>/);
});
