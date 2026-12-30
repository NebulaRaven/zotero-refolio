import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { script } from './source.mts';

const source = script(new URL('../src/upstream/app/itemActivity.ts', import.meta.url));

async function activity() {
  const saved: string[] = [];
  const item = (name: string, editable = true, parent?: object) => {
    const self: any = { dateModified: 'old', isEditable: () => editable, saveTx: async () => { saved.push(name); } };
    self.topLevelItem = parent ?? self;
    return self;
  };
  const paper = item('paper');
  const items = new Map([[1, item('pdf', true, paper)], [2, item('locked', false)]]);
  const readers: Record<string, object> = { 'tab-1': { _item: { id: 1 } } };
  const ctx: vm.Context = {
    isEnabel: () => true, getCurrentUTCTime: () => 'now',
    Zotero: { Items: { get: (id: number) => items.get(id) ?? false }, Reader: { getByTabID: (id: string) => readers[id] } },
    Zotero_Tabs: { selectedID: 'tab-1' }
  };
  vm.runInNewContext(await source, ctx);
  return async (event: string, ids: unknown[], extraData?: object) => {
    saved.length = 0;
    await ctx.handleItemActivity(event, 'tab', ids, extraData);
    return [...saved];
  };
}

test('opening, selecting and loading a tab updates its attachment and the paper', async () => {
  const notify = await activity();
  assert.deepEqual(await notify('add', ['tab-9'], { 'tab-9': { itemID: 1, type: 'reader' } }), ['pdf', 'paper']);
  assert.deepEqual(await notify('select', ['tab-1'], { 'tab-1': { type: 'reader' } }), ['pdf', 'paper']);
  assert.deepEqual(await notify('load', ['tab-9'], { 'tab-9': { data: { itemID: 1 }, type: 'reader' } }), ['pdf', 'paper']);
});

test('tabs that are restored, unloaded, closed or show no item leave dates alone', async () => {
  const notify = await activity();
  assert.deepEqual(await notify('add', ['tab-9'], { 'tab-9': { itemID: 1, type: 'reader-unloaded' } }), []);
  assert.deepEqual(await notify('close', [['tab-1']], { 'tab-1': { windowID: 'win' } }), []);
  assert.deepEqual(await notify('select', ['library'], { library: { type: 'library' } }), []);
});

test('an item in a read-only library is left alone', async () => {
  const notify = await activity();
  assert.deepEqual(await notify('add', ['tab-9'], { 'tab-9': { itemID: 2, type: 'reader' } }), []);
});
