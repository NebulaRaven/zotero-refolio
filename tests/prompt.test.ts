import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { script } from './source.mts';
import { domFixture } from './dom-fixture.ts';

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

test('a search result lets its owning pane select or open the correct library tab', async () => {
  const commands: any[] = [], selected: number[] = [];
  let click: () => void;
  const pane = { selectItem: (id: number) => selected.push(id) };
  const ctx: vm.Context = {
    config: { addonRef: 'test' }, getString: key => key, document: {}, window: { setTimeout, clearTimeout },
    ZoteroPane: { selectItem: assert.fail }, Zotero_Tabs: { select: assert.fail },
    ztoolkit: { log() {}, Prompt: { register: list => commands.push(...list), unregister() {} },
      UI: { createElement: (_doc, _tag, options) => {
        if (options.listeners) click = options.listeners.find(listener => listener.type === 'click').listener;
        return { append() {} };
      } } },
    Zotero: { Search: class { addCondition() {} async search() { return [9]; } },
      Items: { getAsync: async () => ({ isRegularItem: () => true }), get: id => ({ id, getField: () => '' }) } }
  };
  vm.runInNewContext(await script(promptFile), ctx);
  const stop = await ctx.registerAllCommands();
  await commands.find(command => command.id.endsWith('-prompt-search')).callback({
    inputNode: { value: 'example' }, promptNode: { style: {}, isConnected: true, ownerDocument: { defaultView: { ZoteroPane: pane } } },
    showTip() {}, exit() {}, createCommandsContainer: () => ({ classList: { add() {} }, appendChild() {} })
  });
  click!();
  assert.deepEqual(selected, [9]);
  stop();
});
