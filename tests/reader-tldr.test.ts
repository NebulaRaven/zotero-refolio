import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { testGetString } from './localization.ts';
import { script } from './source.mts';

const upstream = new URL('../src/upstream/features/reader/', import.meta.url);
const source = Promise.all(['tldrLogic.ts', 'TLDR.ts'].map(name => script(new URL(name, upstream)))).then(parts => parts.join('\n'));

async function pane({ autoTranslate = false } = {}) {
  let section: any;
  const events = new Map<string, () => unknown>(), logged: unknown[] = [], messages: Array<{ text: string; type: string }> = [];
  const input = { isConnected: true, value: '', placeholder: '', addEventListener: (type: string, callback: () => unknown) => events.set(type, callback) };
  const body: any = { isConnected: true, querySelector: () => input, closest: () => ({ querySelector: () => ({ clientHeight: 100 }) }), style: { setProperty() {} } };
  const responses = new Map<string, () => object>();
  const ctx: vm.Context = {
    config: { addonID: 'test', addonRef: 'test' }, getString: testGetString, getPref: () => autoTranslate, window: { alert: assert.fail },
    Zotero: {
      ItemPaneManager: { registerSection(value: object) { section = value; return 'tldr'; }, unregisterSection() {} },
      HTTP: { request: async (_method: string, url: string) => responses.get(/paper\/(.*)\?/.exec(url)![1])!() },
      Prefs: { get: () => undefined },
      PDFTranslate: { api: { translate: async (text: string) => ({ status: 'success', result: `${text} eins\n\nzwei: drei\r\n` }) } }
    },
    ztoolkit: {
      log: (...args: unknown[]) => logged.push(args),
      ExtraField: { getExtraField: (item: any, key: string) => item.extra[key], setExtraField: async (item: any, key: string, value: string) => { item.extra[key] = value; } },
      ProgressWindow: class { createLine(line: { text: string; type: string }) { messages.push(line); return this; } show() {} }
    }
  };
  vm.runInNewContext(await source, ctx);
  ctx.registerTLDRPane({ MozXULElement: { insertFTLIfNeeded() {} } });
  section.onInit({ body });
  const paper = (id: number, DOI = '', extra: Record<string, string> = {}, editable = true) => ({ id, extra, isEditable: () => editable, getField: () => DOI });
  return {
    input, logged, messages, responses, paper,
    async select(item: object) {
      section.onItemChange({ body, item, tabType: 'library', setEnabled() {} });
      const rendering = section.onRender({ body, item });
      return { shownAtOnce: input.value, rendered: await rendering };
    },
    type(text: string) { input.value = text; events.get('input')!(); },
    change: () => events.get('change')!(),
    click: (type: string, item: object) => section.sectionButtons.find((button: any) => button.type === type).onClick({ body, item })
  };
}

const failure = () => { throw new Error('offline'); };

test('line breaks in a typed, translated or downloaded TLDR are saved as spaces', async () => {
  const f = await pane({ autoTranslate: true });
  const typed = f.paper(1, '', { TLDR: 'Old' });
  await f.select(typed);
  f.type('First line\n\n  Second: line\r\n');
  await f.change();
  assert.equal(typed.extra.TLDR, 'First line Second: line');
  assert.equal(f.input.value, 'First line Second: line');
  await f.click('translate', typed);
  assert.equal(typed.extra.TLDR, 'First line Second: line eins zwei: drei');
  const downloaded = f.paper(2, 'doi-2');
  f.responses.set('doi-2', () => ({ response: { tldr: { text: 'Summary' } } }));
  await f.select(downloaded);
  assert.equal(downloaded.extra.TLDR, 'Summary eins zwei: drei');
  assert.equal(f.input.value, 'Summary eins zwei: drei');
});

test('a failed request leaves nothing of the previous item to show, translate or save', async () => {
  const f = await pane();
  const a = f.paper(1, 'doi-1', { TLDR: 'Summary of A' }), b = f.paper(2, 'doi-2', { remark: 'Remark on B' }), c = f.paper(3, 'doi-3');
  f.responses.set('doi-2', failure).set('doi-3', failure);
  await f.select(a);
  assert.equal(f.input.value, 'Summary of A');
  assert.equal((await f.select(b)).shownAtOnce, '');
  assert.equal(f.input.value, 'Remark on B');
  await f.select(c);
  assert.equal(f.input.value, '');
  await f.change();
  assert.deepEqual(c.extra, {});
  assert.equal(f.logged.length, 2);
});

test('the refresh button reports a failed request and keeps the current text', async () => {
  const f = await pane();
  const item = f.paper(1, 'doi-1', { TLDR: 'Saved' });
  f.responses.set('doi-1', failure);
  await f.select(item);
  await f.click('refresh', item);
  assert.deepEqual(f.messages.map(message => message.type), ['fail']);
  assert.equal(f.input.value, 'Saved');
  f.responses.set('doi-1', () => ({ response: { error: 'Paper not found' } }));
  await f.click('refresh', item);
  assert.equal(f.messages[1].text, testGetString('ui-no-tldr'));
});

test('refreshing an item without a DOI does not put the hint into the text that gets saved', async () => {
  const f = await pane();
  const item = f.paper(1);
  await f.select(item);
  await f.click('refresh', item);
  assert.equal(f.input.value, '');
  assert.equal(f.input.placeholder, testGetString('ui-doi-required-for-summary'));
});

test('a draft not saved before another item is shown is saved to its own item', async () => {
  const f = await pane();
  const a = f.paper(1), b = f.paper(2, '', { TLDR: 'Summary of B' });
  await f.select(a);
  f.type('Draft for A');
  await f.select(b);
  await f.change();
  assert.deepEqual([a.extra.TLDR, b.extra.TLDR, f.input.value], ['Draft for A', 'Summary of B', 'Summary of B']);
});

test('a downloaded TLDR is shown but not saved in a library that cannot be edited', async () => {
  const f = await pane();
  const item = f.paper(1, 'doi-1', {}, false);
  f.responses.set('doi-1', () => ({ response: { tldr: { text: 'Summary' } } }));
  await f.select(item);
  assert.equal(f.input.value, 'Summary');
  assert.deepEqual(item.extra, {});
});
