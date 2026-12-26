import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { script } from './source.mts';

const source = new URL('../src/upstream/features/reader/reader.ts', import.meta.url);

async function highlights(failure = '') {
  const calls: string[] = [], alerts: string[] = [];
  const position = (pageIndex: number) => JSON.stringify({ pageIndex, rects: [[pageIndex, 2, 9, 8]] });
  const highlight = (key: string, pageIndex: number) => ({
    key, parentID: 8, annotationType: 'highlight', annotationPosition: position(pageIndex), annotationText: key,
    annotationComment: key + ' comment', annotationColor: '#ff0', annotationIsExternal: false,
    isAnnotation: () => true, isEditable: () => true, getRelations: () => ({}),
    tags: new Map([[key, 0], ['shared', pageIndex === 4 ? 0 : 1]]),
    getTags() { return [...this.tags].map(([tag, type]) => ({ tag, type })); },
    hasTag(tag: string) { return this.tags.has(tag); },
    addTag(tag: string, type: number) { this.tags.set(tag, type); },
    async save() { calls.push('save ' + key); await Promise.resolve(); if (failure === 'save') throw new Error(failure); calls.push('saved'); return true; },
    async erase() { calls.push('erase ' + key); await Promise.resolve(); if (failure === 'erase') return false; calls.push('erased'); },
    async reload() { calls.push('reload ' + key); this.annotationPosition = position(pageIndex); this.annotationText = key; }
  });
  const a = highlight('first', 4), b = highlight('second', 5);
  const pending = new Map<string, object>();
  const reader = { _item: { libraryID: 2, id: 8, isPDFAttachment: () => true }, _isReadOnly: () => false,
    _internalReader: { _annotationManager: { _unsavedAnnotations: pending } } };
  let onMenu: (event: object) => void;
  const ctx: vm.Context = { getString: key => key, config: {}, window: { alert: message => alerts.push(message) },
    ztoolkit: { log() {} }, Zotero: {
      Reader: { registerEventListener: (_, handler) => { onMenu = handler; }, unregisterEventListener() {} },
      Annotations: { ANNOTATION_POSITION_MAX_SIZE: 65000 },
      Items: { getByLibraryAndKey: (library, key) => library === 2 && [a, b].find(x => x.key === key) },
      DB: { async executeTransaction(fn) {
        calls.push('begin');
        try { await fn(); calls.push('commit'); } catch (error) { calls.push('rollback'); throw error; }
      } }
    } };
  vm.runInNewContext(await script(source), ctx);
  const stop = ctx.mergeAnnotations();
  const open = (ids = ['second', 'first']) => {
    let command: (() => Promise<void>) | undefined;
    onMenu({ reader, params: { ids }, append: entry => { command = entry.onCommand; } });
    return command;
  };
  return { a, b, reader, open, stop, calls, alerts };
}

test('merging adjacent highlights retains both page geometries, comments and tags in page order', async () => {
  const { a, open, calls, alerts } = await highlights();
  await open()!();
  assert.deepEqual(JSON.parse(a.annotationPosition), { pageIndex: 4, rects: [[4, 2, 9, 8]], nextPageRects: [[5, 2, 9, 8]] });
  assert.equal(a.annotationText, 'first second');
  assert.equal(a.annotationComment, 'first comment\nsecond comment');
  assert.deepEqual([...a.tags], [['first', 0], ['shared', 0], ['second', 0]]);
  assert.deepEqual(calls, ['begin', 'save first', 'saved', 'erase second', 'erased', 'commit']);
  assert.deepEqual(alerts, []);
});

test('only two editable single-page highlights in the same PDF can be merged', async () => {
  const { b, reader, open, calls } = await highlights();
  for (const keys of [[], ['first'], ['first', 'first'], ['first', 'other'], ['first', 'second', 'third']]) {
    assert.equal(open(keys), undefined);
  }
  const original = { ...b };
  for (const invalid of [
    { annotationIsExternal: true }, { annotationType: 'note' }, { parentID: 7 }, { isEditable: () => false },
    { annotationColor: '#fff' }, { getRelations: () => ({ link: ['test'] }) }, { annotationPosition: 'invalid' },
    ...[4, 6].map(pageIndex => ({ annotationPosition: JSON.stringify({ pageIndex, rects: [[1, 2, 3, 4]] }) })),
    { annotationPosition: JSON.stringify({ pageIndex: 5, rects: [[1, 2, 3, 4]], nextPageRects: [[1, 1, 2, 2]] }) },
    { annotationPosition: JSON.stringify({ pageIndex: 5, rects: [[1, 2, 3]] }) }
  ]) {
    Object.assign(b, original, invalid);
    assert.equal(open(), undefined);
  }
  Object.assign(b, original);
  const pending = reader._internalReader._annotationManager._unsavedAnnotations;
  pending.set('second', { comment: 'Unsaved edit' });
  assert.equal(open(), undefined);
  pending.clear();
  const before = open()!;
  reader._isReadOnly = () => true;
  assert.equal(open(), undefined);
  await before();
  assert.deepEqual(calls, ['begin', 'rollback']);
});

test('a failed save never erases the other highlight, and either failure rolls back cached changes', async () => {
  for (const failure of ['save', 'erase']) {
    const { a, open, calls, alerts } = await highlights(failure);
    await open()!();
    assert.equal(calls.includes('erase second'), failure === 'erase');
    assert.deepEqual(calls.slice(-3), ['rollback', 'reload first', 'reload second']);
    assert.equal(a.annotationText, 'first');
    assert.deepEqual(alerts, ['ui-error-merge-highlights']);
  }
});
