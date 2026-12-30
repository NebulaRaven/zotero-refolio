import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { script } from './source.mts';

const upstream = new URL('../src/upstream/', import.meta.url);
const plain = value => JSON.parse(JSON.stringify(value));
const paper = (key: string, libraryID = 3) => ({ key, libraryID, isRegularItem: () => true });
const legacy = (itemKey: string, seconds: number) => ({
  note: 'Legacy note\n' + JSON.stringify({ itemKey, pageNum: 2, pageTime: { 0: seconds } })
});

async function fixture(content: string | Error | undefined, name = 'style-personal') {
  const writes: string[] = [], alerts: string[] = [];
  const notes = new Map<number, { note: string }>();
  const source = { libraryID: 3, getNotes: () => [...notes.keys()] };
  const libraries = [{ libraryID: 3, libraryType: 'user' }, { libraryID: 7, libraryType: 'group', libraryTypeID: 100 }];
  const owners = new Set([3]);
  const ctx: vm.Context = { window: { alert: message => alerts.push(message), setTimeout: () => 1, clearTimeout() {} },
    getString: (key, { args }) => key + ' ' + args.file, getPref: () => false, ztoolkit: { log() {} },
    addon: { api: {} }, IOUtils: { exists: async () => content !== undefined },
    PathUtils: { isAbsolute: path => path.startsWith('/'), joinRelative: (dir, file) => dir + '/' + file },
    Zotero: { DataDirectory: { dir: '/data' },
      Libraries: { userLibraryID: 3, get: id => libraries.find(lib => lib.libraryID === id), getAll: () => libraries },
      Promise: { defer() {
        let resolve;
        const promise = new Promise(done => { resolve = done; });
        return { promise, resolve };
      } },
      File: {
        async getContentsAsync() { if (content instanceof Error) throw content; return content; },
        async putContentsAsync(_, text) { writes.push(text); }
      },
      Items: { get: id => notes.get(id), getByLibraryAndKey: (library, key) => library === 3 && key !== 'missing' && paper(key),
        getIDFromLibraryAndKey: id => owners.has(id) && id }
    } };
  for (const file of ['platform/persistence/storage.ts', 'features/workspace/prompt.ts']) {
    vm.runInNewContext(await script(new URL(file, upstream)), ctx);
  }
  const storage = ctx.addon.api.storage = new ctx.LocalStorage(name);
  await storage.lock.promise;
  const migrate = async () => plain(await ctx.migrateReadingTime(source, () => {}));
  return { ctx, storage, notes, writes, alerts, migrate, owners, libraries };
}

test('only missing files start writable and empty, including absolute storage paths', async () => {
  const { storage, writes, alerts } = await fixture(undefined, '/custom/records.json');
  assert.equal(storage.filename, '/custom/records.json');
  await storage.set(paper('A'), 'other', 'x');
  await storage.flush();
  assert.deepEqual(JSON.parse(writes[0]), { A: { other: 'x' } });
  assert.deepEqual(alerts, []);
});

test('read errors and invalid storage files warn once and never overwrite the original', async () => {
  for (const content of [new Error('denied'), '{', 'null', '[]', '{"A":42}']) {
    const { storage, writes, alerts, migrate, notes } = await fixture(content);
    const reason = content instanceof Error ? 'read' : 'invalid';
    assert.deepEqual(alerts, ['ui-error-storage-' + reason + ' /data/style-personal.json']);
    await assert.rejects(storage.set(paper('Coloring'), 'tag', { color: 'red' }), /storage-/);
    notes.set(1, legacy('A', 3600));
    assert.deepEqual(await migrate(), { count: 0, hours: '0.00', skipped: 0, failed: 1 });
    await storage.flush();
    await storage.dispose();
    assert.equal(alerts.length, 1);
    assert.deepEqual(writes, []);
  }
});

test('explicit migration works with recording off, preserves existing data and only counts saved time', async () => {
  const initial = { B: { readingTime: { page: 1, data: { 0: 42 } } }, A: { other: 2 } };
  const { storage, notes, migrate, writes, ctx } = await fixture(JSON.stringify(initial));
  await storage.set(paper('A'), 'readingTime', { page: 1, data: { 0: 1 } });
  await storage.updateReadingTime(paper('A'), () => assert.fail('recording is disabled'));
  assert.equal(storage.get(paper('A'), 'readingTime'), undefined);
  notes.set(1, legacy('A', 3600));
  notes.set(2, legacy('A', 5));
  notes.set(3, legacy('B', 900));
  notes.set(4, legacy('missing', 100));
  notes.set(5, { note: 'broken' });
  notes.set(6, legacy('C', -1));
  notes.set(7, { note: JSON.stringify({ title: 'Ambiguous', pageNum: 1, pageTime: { 0: 90 } }) });
  ctx.Zotero.Search = class {
    constructor({ libraryID }) { assert.equal(libraryID, 3); }
    addCondition(field, operator) { assert.equal(field, 'title'); assert.equal(operator, 'is'); }
    async search() { return [5, 6]; }
  };
  assert.deepEqual(await migrate(), { count: 1, skipped: 4, failed: 2, hours: '1.00' });
  assert.deepEqual(JSON.parse(writes[0]), { A: { other: 2, 'readingTime:user': { page: 2, data: { 0: 3600 } } }, B: initial.B });
  assert.deepEqual(await migrate(), { count: 0, skipped: 5, failed: 2, hours: '0.00' });
  assert.equal(writes.length, 1);
});

test('migration awaits the file write and leaves a failed import retryable', async () => {
  const { ctx, notes, storage, migrate } = await fixture('{}');
  notes.set(1, legacy('A', 1800));
  const write = ctx.Zotero.File.putContentsAsync;
  let rejectWrite, finished = false;
  ctx.Zotero.File.putContentsAsync = () => new Promise((_, reject) => { rejectWrite = reject; });
  const result = migrate().then(value => { finished = true; return value; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(finished, false);
  rejectWrite(new Error('disk full'));
  assert.deepEqual(await result, { count: 0, skipped: 0, failed: 1, hours: '0.00' });
  assert.equal(storage.get(paper('A'), 'readingTime'), undefined);
  ctx.Zotero.File.putContentsAsync = write;
  assert.deepEqual(await migrate(), { count: 1, skipped: 0, failed: 0, hours: '0.50' });
});

test('timer writes during a file migration use only successfully committed seconds', async () => {
  for (const fail of [false, true]) {
    const { ctx, notes, storage, migrate, writes } = await fixture('{"A":{"other":3}}');
    notes.set(1, legacy('A', 3600));
    ctx.getPref = () => true;
    const original = ctx.Zotero.File.putContentsAsync;
    let release: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    ctx.Zotero.File.putContentsAsync = async (...args) => {
      await blocked;
      if (fail) throw new Error('disk full');
      await original(...args);
    };
    const migrating = migrate();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(storage.get(paper('A'), 'readingTime'), undefined);
    const add = () => storage.updateReadingTime(paper('A'), saved => ({
      page: 2, data: { 0: (saved?.data[0] ?? 0) + 20 }
    }));
    const saving = Promise.all([add(), add()]);
    await new Promise(resolve => setImmediate(resolve));
    ctx.Zotero.File.putContentsAsync = original;
    release!();
    assert.deepEqual(await migrating, fail
      ? { count: 0, skipped: 0, failed: 1, hours: '0.00' }
      : { count: 1, skipped: 0, failed: 0, hours: '1.00' });
    await saving;
    await storage.flush();
    assert.deepEqual(JSON.parse(writes.at(-1)!).A, { other: 3, 'readingTime:user': { page: 2, data: { 0: fail ? 40 : 3640 } } });
  }
});

test('migration saves pending timers to disk first and stops if any window failed to save', async () => {
  const { ctx, storage, notes, migrate, writes } = await fixture('{}');
  ctx.getPref = () => true;
  const current = { page: 2, data: { 0: 30 } };
  const save = { async saveReadingTime() { await storage.set(paper('A'), 'readingTime', current); return true; } };
  notes.set(1, legacy('A', 3600));
  ctx.addon.api.readingRecorders = new Set([save]);
  assert.deepEqual(await migrate(), { count: 0, skipped: 1, failed: 0, hours: '0.00' });
  assert.deepEqual(JSON.parse(writes[0]).A['readingTime:user'], current);
  notes.set(1, legacy('B', 3600));
  ctx.addon.api.readingRecorders.add({ saveReadingTime: async () => false });
  assert.deepEqual(await migrate(), { count: 0, skipped: 0, failed: 1, hours: '0.00' });
  assert.equal(storage.get(paper('B'), 'readingTime'), undefined);
});

test('note-backed migration skips existing records and reports partial failures with recording off', async () => {
  const { ctx, notes, migrate } = await fixture('{}');
  const storage = ctx.addon.api.storage = new ctx.AddonItem();
  storage.item = { id: 10 };
  const existing = { note: 'A\n{"readingTime":{"page":1,"data":{"0":22}}}' };
  const declined = { note: 'D\n{"other":1}', setNote(text: string) { this.note = text; }, saveTx: async () => false };
  storage.getNoteItem = item => item.key === 'A' ? existing : item.key === 'D' ? declined : undefined;
  const created: string[] = [];
  storage.createNoteItem = async text => {
    if (text.startsWith('C')) throw new Error('read only');
    created.push(text);
    return { note: text };
  };
  await storage.set(paper('B'), 'readingTime', { page: 2, data: { 0: 5 } });
  await storage.updateReadingTime(paper('B'), () => assert.fail('recording is disabled'));
  assert.deepEqual(created, []);
  for (const [id, key] of ['A', 'B', 'C', 'D'].entries()) notes.set(id, legacy(key, 3600));
  assert.deepEqual(await migrate(), { count: 1, skipped: 1, failed: 2, hours: '1.00' });
  assert.equal(declined.note, 'D\n{"other":1}');
  assert.equal(storage.get(paper('A'), 'readingTime').data[0], 22);
  assert.deepEqual(created, ['B\n{"readingTime:user":{"page":2,"data":{"0":3600}}}']);
});

async function readingFixture(backend: 'file' | 'note', row: object = {}) {
  const f = await fixture(JSON.stringify({ A: row }));
  const { ctx } = f;
  let storage = f.storage;
  const note = {
    note: 'A\n' + JSON.stringify(row), _displayTitle: 'A', parentID: 10,
    setNote(value: string) { this.note = value; }, async saveTx() { return true; }
  };
  if (backend === 'note') {
    f.notes.set(1, note);
    storage = ctx.addon.api.storage = new ctx.AddonItem();
    storage.item = { id: 10, getNotes: () => [1] };
  }
  const saved = async () => {
    if (backend === 'note') return JSON.parse(note.note.split('\n')[1]);
    await storage.flush();
    return JSON.parse(f.writes.at(-1)!).A;
  };
  let enabled = true, tick!: () => Promise<void>;
  const pdf = (item: ReturnType<typeof paper>, pageNumber = 1) => ({
    _item: { parentItem: item }, _internalReader: { _lastView: { _iframeWindow: {
      PDFViewerApplication: { pagesCount: 2, pdfViewer: { _location: { pageNumber, top: 0, left: 0, scale: 1 } } }
    } } }
  });
  const tabs = ctx.Zotero_Tabs = { selectedID: 0 };
  const readers = [pdf(paper('A')), pdf(paper('B')), pdf(paper('A', 7), 2), pdf(paper('A'))];
  ctx.Zotero.Reader = { getByTabID: id => readers[id] };
  const prefs = new Map<string, unknown>();
  ctx.getPref = key => key === 'recordInterval' ? 20 : key === 'readingProgress.recordingEnabled' ? enabled : prefs.get(key);
  ctx.setPref = (key, value) => prefs.set(key, value);
  ctx.registerNotify = () => () => {};
  Object.assign(ctx.window, { addEventListener() {}, removeEventListener() {}, setInterval(fn) { tick = fn; return 1; }, clearInterval() {} });
  vm.runInNewContext(await script(new URL('features/reader/record.ts', upstream)), ctx);
  const recorder = new ctx.Record();
  return { ...f, storage, recorder, saved, tabs, readers, disable() { enabled = false; },
    async read(count: number) { for (let i = 0; i < count; i++) await tick(); } };
}

test('switching PDFs at identical coordinates resets idle time, including attachments of one paper', async () => {
  for (const selectedID of [1, 3]) {
    const f = await readingFixture('file');
    await f.read(5);
    f.tabs.selectedID = selectedID;
    await f.read(3);
    await f.recorder.destroy();
    const item = paper(selectedID === 1 ? 'B' : 'A');
    assert.equal(f.storage.get(item, 'readingTime').data[0], selectedID === 1 ? 60 : 140);
  }
});

test('Reading Mode counts time on the page of the covered PDF view until scrolling stops', async () => {
  const f = await readingFixture('file');
  const page = (pageNumber: number) => ({ _iframeWindow: {
    PDFViewerApplication: { pagesCount: 2, pdfViewer: { _location: { pageNumber, top: 0, left: 0, scale: 1 } } }
  } });
  const overlay = { _iframeWindow: { scrollY: 0 } };
  const internal: any = f.readers[0]._internalReader;
  Object.assign(internal, { _lastView: overlay, _lastViewPrimary: true, _primaryView: page(2), _secondaryView: page(1) });
  for (let i = 0; i < 5; i++) {
    overlay._iframeWindow.scrollY += 100;
    await f.read(1);
  }
  await f.read(6);
  internal._lastViewPrimary = false;
  await f.read(1);
  await f.recorder.destroy();
  assert.deepEqual(plain(f.storage.get(paper('A'), 'readingTime')), { page: 2, data: { 0: 20, 1: 160 } });
});

for (const backend of ['file', 'note'] as const) {
  test(`${backend} preserves pending seconds when recording stops and collects no more`, async () => {
    for (const inFlight of [false, true]) {
      const f = await readingFixture(backend);
      await f.read(3);
      const pending = inFlight && f.recorder.saveReadingTime();
      f.disable();
      await pending;
      await f.read(3);
      assert.equal(await f.recorder.destroy(), true);
      assert.deepEqual((await f.saved())['readingTime:user'].data, { 0: 60 });
    }
  });

  test(`${backend} adds to unambiguous legacy time without exposing it to a second library`, async () => {
    const old = { page: 2, data: { 0: 15 } };
    const f = await readingFixture(backend, { readingTime: old, other: 2 });
    f.owners.clear(); f.owners.add(7);
    assert.deepEqual(plain(f.storage.get(paper('A', 7), 'readingTime')), old);
    f.tabs.selectedID = 2;
    await f.read(1);
    await f.recorder.destroy();
    const row = await f.saved();
    assert.equal(row.other, 2);
    assert.deepEqual(row['readingTime:group:100'].data, { 0: 15, 1: 20 });
    f.libraries[1].libraryID = 9;
    assert.deepEqual(plain(f.storage.get(paper('A', 9), 'readingTime').data), { 0: 15, 1: 20 });
    assert.equal(f.storage.get(paper('A'), 'readingTime'), undefined);
  });

  test(`${backend} isolates two libraries sharing an item key and keeps ambiguous old time intact`, async () => {
    const old = { page: 2, data: { 0: 42 } };
    const f = await readingFixture(backend, { readingTime: old, other: 2 });
    f.owners.add(7);
    const user = paper('A'), group = paper('A', 7);
    for (const item of [user, group]) assert.equal(f.storage.get(item, 'readingTime'), undefined);
    await f.read(2);
    f.tabs.selectedID = 2;
    await f.read(1);
    await f.recorder.destroy();
    assert.deepEqual(plain(f.storage.get(user, 'readingTime').data), { 0: 40 });
    assert.deepEqual(plain(f.storage.get(group, 'readingTime').data), { 1: 20 });
    const row = await f.saved();
    assert.deepEqual(row.readingTime, old);
    assert.equal(row.other, 2);
  });

  test(`${backend} does not assign ambiguous legacy time to the last remaining library`, async () => {
    const old = { page: 2, data: { 0: 42 } };
    const f = await readingFixture(backend, { readingTime: old });
    f.owners.add(7);
    assert.equal(f.storage.get(paper('A'), 'readingTime'), undefined);
    f.owners.delete(3);
    assert.equal(f.storage.get(paper('A', 7), 'readingTime'), undefined);
    f.tabs.selectedID = 2;
    await f.read(1);
    await f.recorder.destroy();
    const row = await f.saved();
    assert.deepEqual(row.readingTime, old);
    assert.deepEqual(row['readingTime:group:100'].data, { 1: 20 });
  });

  test(`${backend} imports both libraries sharing a key once, even in a single batch`, async () => {
    const f = await readingFixture(backend);
    f.owners.add(7); f.disable();
    const entries = [paper('A'), paper('A', 7)].map((item, i) => ({ item, record: { page: 2, data: { 0: i + 1 } } }));
    assert.equal((await f.storage.importReadingTime(entries)).imported.length, 2);
    assert.equal((await f.storage.importReadingTime(entries)).imported.length, 0);
    const row = await f.saved();
    assert.equal(row['readingTime:user'].data[0], 1);
    assert.equal(row['readingTime:group:100'].data[0], 2);
    await f.recorder.destroy();
  });
}
