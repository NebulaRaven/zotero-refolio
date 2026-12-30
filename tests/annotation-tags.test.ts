import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { script } from './source.mts';

const source = script(new URL('../src/upstream/utils/base.ts', import.meta.url), 'addColorNameTag');

async function colorNameTags(annotations: Record<number, { editable?: boolean; fails?: boolean }>) {
  let notify: (event: string, type: string, ids: number[], extraData?: object) => Promise<void> = async () => {};
  const tagged: number[] = [], logged: unknown[] = [];
  const items = new Map(Object.entries(annotations).map(([id, { editable = true, fails = false }]) => [Number(id), {
    isAnnotation: () => true, isEditable: () => editable, annotationColor: '#ffd400', addTag: (name: string) => assert.equal(name, 'Yellow'),
    saveTx: async () => { if (fails || !editable) throw new Error('not saved'); tagged.push(Number(id)); }
  }]));
  const context: vm.Context = {
    registerNotify: (_types: string[], callback: typeof notify) => { notify = callback; return () => {}; },
    getPref: (key: string) => key === 'function.addColorNameTag.enable' ? true : [['general.yellow', '#ffd400']],
    findAnnotationColorName: () => 'general.yellow',
    ztoolkit: { log: (...message: unknown[]) => logged.push(message) },
    Zotero: { Promise: { delay: async () => {} }, getString: () => 'Yellow', Items: { get: (id: number) => items.get(id) ?? false } }
  };
  vm.runInNewContext(await source, context);
  context.addColorNameTag();
  return { notify, tagged, logged };
}

test('colour-name tags skip IDs Zotero no longer knows about and still tag the rest', async () => {
  const { notify, tagged } = await colorNameTags({ 5: {} });
  await notify('add', 'item', [99, 5]);
  assert.deepEqual(tagged, [5]);
});

test('colour-name tags leave annotations downloaded by sync alone', async () => {
  const { notify, tagged } = await colorNameTags({ 5: {} });
  await notify('add', 'item', [5], { skipAutoSync: true });
  assert.deepEqual(tagged, []);
});

test('an annotation that cannot be edited or saved does not stop the ones after it', async () => {
  const { notify, tagged, logged } = await colorNameTags({ 5: { editable: false }, 6: { fails: true }, 7: {} });
  await notify('add', 'item', [5, 6, 7]);
  assert.deepEqual(tagged, [7]);
  assert.equal(logged.length, 1);
});
