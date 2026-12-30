import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { script } from './source.mts';
import { testGetString, testGetErrorMessage } from './localization.ts';
import { spCitationGraph, spNormalizeDOI, SPCitationClient } from '../src/core/graph.ts';

function paper(id: number, doi = `10.1000/${id}`, libraryID = 1) {
  return { id, key: `KEY${id}`, libraryID, doi, relatedItems: [] as string[], saved: [] as unknown[], deleted: false,
    // The items merged into this one, as Zotero records them.
    replaces: [] as string[], getRelationsByPredicate(predicate) { return predicate === 'dc:replaces' ? this.replaces : []; },
    getField(name: string) { return name === 'DOI' ? this.doi : `Paper ${id}`; },
    getDisplayTitle() { return `Paper ${id}`; }, isRegularItem: () => true, isEditable: () => true,
    addRelatedItem(item) { this.relatedItems.push(item.key); },
    removeRelatedItem(item) { this.relatedItems = this.relatedItems.filter(key => key !== item.key); },
    async save(options) { this.saved.push(options); }
  };
}

async function fixture(items = [paper(1), paper(2)], disk: Record<string, any> = {}) {
  const preferences = new Map<string, unknown>();
  const prompts: unknown[][] = [], responses: Array<{ button: number; remember: boolean }> = [];
  const requests: string[] = [], notices: string[] = [], errors: unknown[] = [];
  const timers = new Map<number, () => Promise<void>>();
  let tick = 0, observer: any, unregistered = 0, transactions = 0, disposed = 0, refreshed = 0;
  const context: vm.Context = {
    spCitationGraph, spNormalizeDOI, SPCitationClient, AbortController,
    config: { addonRef: 'stylepersonal' }, getString: testGetString, getErrorMessage: testGetErrorMessage,
    getPref: key => preferences.get(key), setPref: (key, value) => preferences.set(key, value),
    getFirstSelectedLibraryID: () => 1,
    addon: { data: { alive: true }, api: { refreshGraphView: async () => { refreshed++; } } },
    window: { alert: text => notices.push(text), setTimeout(fn) { timers.set(++tick, fn); return tick; }, clearTimeout(id) { timers.delete(id); } },
    LocalStorage: class {
      cache = structuredClone(disk); lock = { promise: Promise.resolve() };
      async setAndFlush(entries) {
        for (const { item, key, value } of entries) {
          const row = this.cache[item.key] ??= {};
          if (value === undefined) delete row[key];
          else row[key] = value;
        }
        Object.assign(disk, structuredClone(this.cache));
      }
      async dispose() { disposed++; }
    },
    ChromeUtils: { importESModule: () => context.window },
    Services: { prompt: { BUTTON_POS_0: 1, BUTTON_POS_1: 256, BUTTON_TITLE_IS_STRING: 127,
      confirmEx(...args) { prompts.push(args); const response = responses.shift() || { button: 1, remember: false }; args[8].value = response.remember; return response.button; }
    } },
    ztoolkit: { ProgressWindow: class {
      createLine({ text }) { notices.push(text); return this; } show() { return this; } close() {} changeLine() {}
    } },
    Zotero: {
      getMainWindow: () => context.window,
      Items: { getAll: async library => items.filter(item => item.libraryID === library),
        get: id => items.find(item => item.id === id) ?? false, getAsync: async id => items.find(item => item.id === id) ?? false },
      Libraries: { get: id => ({ id, name: `Library ${id}`, editable: true }) },
      Relations: { replacedItemPredicate: 'dc:replaces' },
      URI: { getURIItemLibraryKey: uri => { const [, libraryID, key] = uri.match(/^zotero:\/\/(\d+)\/(\w+)$/) ?? []; return key ? { libraryID: Number(libraryID), key } : false; } },
      DB: { executeTransaction: async operation => { transactions++; await operation(); } },
      Promise: { delay: async () => {} }, logError: error => errors.push(error),
      Notifier: { registerObserver(value) { observer = value; return 'citations'; }, unregisterObserver(id) { assert.equal(id, 'citations'); unregistered++; } },
      HTTP: { request: async (_method, url) => {
        requests.push(decodeURIComponent(url.split('/works/')[1]));
        return { response: { status: 'ok', message: { reference: [{ DOI: items[1]?.doi }] } } };
      } }
    }
  };
  vm.createContext(context);
  for (const file of ['citations', 'citationPrompts']) vm.runInContext(await script(new URL(`../src/app/${file}.ts`, import.meta.url)), context);
  return { context, items, disk, preferences, prompts, responses, requests, notices, errors, timers,
    notify(event, ids) { observer.notify(event, 'item', ids); },
    async flush() { const tasks = [...timers.values()]; timers.clear(); for (const task of tasks) await task(); },
    get unregistered() { return unregistered; }, get transactions() { return transactions; }, get disposed() { return disposed; }, get refreshed() { return refreshed; }
  };
}

test('citation updates persist direction, add both native related links and preserve unrelated links and metadata', async () => {
  const f = await fixture(); f.items[0].relatedItems.push('EXISTING');
  assert.equal(await f.context.spFetchCitationRelations(), true);
  assert.deepEqual(f.items.map(item => item.relatedItems), [['EXISTING', 'KEY2'], ['KEY1']]);
  assert.deepEqual(structuredClone(f.items.map(item => item.saved)), [[{ skipDateModifiedUpdate: true }], [{ skipDateModifiedUpdate: true }]]);
  assert.deepEqual(f.context.addon.api.citationReport.edges, [{ source: 1, target: 2 }]);
  assert.deepEqual(f.disk.references['10.1000/1'].references, ['10.1000/2']);
  assert.equal(f.refreshed, 1);
  await f.context.spFetchCitationRelations();
  assert.equal(f.requests.length, 2, 'Fresh cache should avoid another network query');
  assert.equal(f.items[0].saved.length, 1, 'Existing associations should not be rewritten');
  const restored = await fixture(f.items, f.disk);
  const graph = await restored.context.spGetCitationGraph(f.items);
  assert.deepEqual(graph.citationEdges, [{ source: 1, target: 2 }]);
  assert.deepEqual(graph.nodes[2].links, {});
  assert.equal(restored.requests.length, 0);
});

test('manual citations support missing DOIs, persist item identities, and remain directed and idempotent', async () => {
  const f = await fixture([paper(1, ''), paper(2, '')]);
  await f.context.spAddManualCitation(1, 2);
  await f.context.spAddManualCitation(1, 2);
  assert.deepEqual(f.items.map(item => item.relatedItems), [['KEY2'], ['KEY1']]);
  assert.equal(f.items[0].saved.length, 1);
  const reopened = await fixture(f.items, f.disk);
  assert.deepEqual((await reopened.context.spGetCitationGraph(f.items)).citationEdges, [{ source: 1, target: 2 }]);
  await assert.rejects(f.context.spAddManualCitation(1, 1), /ui-error-citation-select-two/);
  f.items[1].libraryID = 2;
  await assert.rejects(f.context.spAddManualCitation(1, 2), /ui-error-citation-select-two/);
  assert.equal(f.requests.length, 0);
});

test('manual and fetched citations merge without duplicate edges or cross-library matches', () => {
  const items = [paper(1), paper(2), paper(3, '10.1000/2', 2), paper(4, '', 1)];
  const graph = spCitationGraph(items, new Map([['10.1000/1', ['10.1000/2']]]), new Map([['1/KEY1', ['KEY2', 'KEY4']]]));
  assert.deepEqual(graph.citationEdges, [{ source: 1, target: 2 }, { source: 1, target: 4 }]);
  assert.deepEqual(graph.nodes[3].links, {});
  assert.equal(graph.citationDataAvailable, true);
});

test('remembered update and skip choices are independent for additions and empty graphs and can be reset', async () => {
  const f = await fixture();
  f.responses.push({ button: 1, remember: true }, { button: 0, remember: true }, { button: 1, remember: false });
  assert.equal(f.context.spConfirmCitationUpdate('added', 2, 'Library'), false);
  assert.equal(f.preferences.get('citations.onAdd'), 'skip');
  assert.equal(f.context.spConfirmCitationUpdate('added', 2, 'Library'), false);
  assert.equal(f.prompts.length, 1);
  assert.equal(f.context.spConfirmCitationUpdate('empty', 2, 'Library'), true);
  assert.equal(f.preferences.get('citations.onEmpty'), 'update');
  assert.equal(f.context.spConfirmCitationUpdate('empty', 2, 'Library'), true);
  assert.equal(f.prompts.length, 2);
  f.preferences.set('citations.onAdd', 'ask');
  assert.equal(f.context.spConfirmCitationUpdate('added', 2, 'Library'), false);
  assert.equal(f.prompts.length, 3);
  assert.equal(f.preferences.get('citations.onAdd'), 'ask');
  assert.equal(f.prompts[0][7], 'Remember this choice and do not ask again');
});

test('declining or skipping prompts causes no HTTP or data writes; explicit update still works', async () => {
  const f = await fixture();
  assert.equal(await f.context.spFetchCitationRelations({ reason: 'added' }), false);
  assert.equal(f.requests.length, 0); assert.equal(f.transactions, 0); assert.deepEqual(f.disk, {});
  f.preferences.set('citations.onAdd', 'skip');
  assert.equal(await f.context.spFetchCitationRelations({ reason: 'added' }), false);
  assert.equal(f.prompts.length, 1);
  assert.equal(await f.context.spFetchCitationRelations(), true);
  assert.equal(f.requests.length, 2);
});

test('adding papers queries only the new batch and matches against the full library and earlier reference lists', async () => {
  const f = await fixture([paper(1), paper(2), paper(3)], { references: {
    '10.1000/1': { at: Date.now(), references: ['10.1000/3'] }
  } });
  f.preferences.set('citations.onAdd', 'update');
  await f.context.spFetchCitationRelations({ reason: 'added', itemIDs: [3] });
  assert.deepEqual(f.requests, ['10.1000/3']);
  assert.deepEqual(f.context.addon.api.citationReport.edges, [{ source: 1, target: 3 }, { source: 3, target: 2 }]);
  assert.deepEqual(f.disk.references['10.1000/1'].references, ['10.1000/3']);
  await f.context.spFetchCitationRelations({ reason: 'added', itemIDs: [3] });
  assert.equal(f.requests.length, 1, 'A batch covered by an intervening query must not be queried again');
});

test('network failures preserve saved references and report the failure', async () => {
  const f = await fixture(undefined, { references: { '10.1000/1': { at: 0, references: ['10.1000/2'] } } });
  f.context.Zotero.HTTP.request = async () => { throw new Error('HTTP 503'); };
  await f.context.spFetchCitationRelations();
  assert.equal(f.context.addon.api.citationReport.available, 0);
  assert.equal(f.context.addon.api.citationReport.failures.length, 2);
  assert.deepEqual(f.context.addon.api.citationReport.edges, []);
  assert.equal(f.transactions, 0);
  assert.deepEqual(f.items.map(item => item.relatedItems), [[], []]);
  assert.deepEqual(f.disk.references['10.1000/1'].references, ['10.1000/2']);
  assert.deepEqual((await f.context.spGetCitationGraph(f.items)).citationEdges, [{ source: 1, target: 2 }]);
});

test('expired references stay available offline but cannot restore a deleted pair from either end', async () => {
  const f = await fixture([paper(1), paper(2), paper(3), paper(4), paper(5), paper(6)], {
    references: {
      '10.1000/1': { at: 0, references: ['10.1000/2', '10.1000/3'] },
      '10.1000/4': { at: Date.now(), references: ['10.1000/1'] },
      '10.1000/5': { at: 0, references: ['10.1000/1'] }
    },
    'manual:1': { KEY1: ['KEY3'] }
  });
  f.context.Services.prompt.confirm = () => true;
  f.context.Zotero.HTTP.request = async (_method, url) => {
    if (decodeURIComponent(url).endsWith('/1')) throw new Error('HTTP 503');
    return { response: { status: 'ok', message: { reference: [{ DOI: '10.1000/1' }] } } };
  };
  await f.context.spFetchCitationRelations({ scope: 'selected', itemIDs: [1, 6] });
  assert.equal(f.context.addon.api.citationReport.failures.length, 1);
  assert.deepEqual(f.context.addon.api.citationReport.edges, [
    { source: 1, target: 3 }, { source: 4, target: 1 }, { source: 6, target: 1 }
  ]);
  assert.deepEqual(f.items[0].relatedItems, ['KEY3', 'KEY4', 'KEY6']);
  assert.deepEqual((await f.context.spGetCitationGraph(f.items)).citationEdges, [
    { source: 1, target: 2 }, { source: 1, target: 3 }, { source: 4, target: 1 },
    { source: 5, target: 1 }, { source: 6, target: 1 }
  ]);
  f.context.Zotero.HTTP.request = async () => ({ response: { status: 'ok', message: { reference: [] } } });
  await f.context.spFetchCitationRelations({ scope: 'selected', itemIDs: [2] });
  assert.deepEqual(f.items[1].relatedItems, []);
  assert.deepEqual(f.context.addon.api.citationReport.edges, []);
});

test('read-only libraries and invalid manual selections fail before any write', async () => {
  const f = await fixture();
  f.context.Zotero.Libraries.get = () => ({ editable: false });
  f.items[0].isEditable = () => false;
  await assert.rejects(f.context.spFetchCitationRelations(), /ui-error-citations-read-only/);
  await assert.rejects(f.context.spAddManualCitation(1, 2), /ui-error-citations-read-only/);
  assert.equal(f.requests.length, 0); assert.equal(f.transactions, 0);
});

test('empty-graph prompts run only on entry, coalesce concurrent entries and stop once a relationship exists', async () => {
  const f = await fixture();
  await Promise.all([f.context.spPromptEmptyCitationGraph(1, () => true), f.context.spPromptEmptyCitationGraph(1, () => true)]);
  assert.equal(f.prompts.length, 1);
  for (let i = 0; i < 3; i++) await f.context.spGetCitationGraph(f.items);
  assert.equal(f.prompts.length, 1, 'Ordinary refresh must not prompt');
  await f.context.spPromptEmptyCitationGraph(1, () => true);
  assert.equal(f.prompts.length, 2, 'An unremembered choice should be asked on the next entry');
  await f.context.spAddManualCitation(1, 2);
  await f.context.spPromptEmptyCitationGraph(1, () => true);
  assert.equal(f.prompts.length, 2);
  assert.equal(f.requests.length, 0);
});

test('empty graphs skip stale checkpoint layers and respect any still-resumable scope', async () => {
  const f = await fixture([paper(1), paper(2), paper(3)], {
    updates: { 1: { items: [['KEY1', '10.1000/1']], completed: [],
      earlier: { items: [['KEY2', '10.1000/2']], completed: [] } } }
  });
  f.preferences.set('citations.onEmpty', 'update');
  f.items[0].deleted = true;
  await f.context.spPromptEmptyCitationGraph(1, () => true);
  assert.deepEqual(f.requests, []);
  assert.ok(f.disk.updates[1].earlier);
  f.items[1].doi = '10.1000/corrected';
  await f.context.spPromptEmptyCitationGraph(1, () => true);
  assert.deepEqual(f.requests, ['10.1000/corrected', '10.1000/3']);
  assert.equal(f.disk.updates[1], undefined);
});

test('resuming a fully stale checkpoint never expands the request to the whole library', async () => {
  const f = await fixture(undefined, { updates: { 1: { items: [['KEY1', '10.1000/old']], completed: [] } } });
  f.context.Services.prompt.confirm = () => assert.fail('no resumable items');
  assert.equal(await f.context.spFetchCitationRelations({ scope: 'resume' }), false);
  assert.deepEqual(f.requests, []);
  assert.equal(f.disk.updates[1], undefined);
});

test('new-item observer skips IDs Zotero no longer knows about', async () => {
  const f = await fixture([paper(1), paper(2)]);
  const stop = f.context.spRegisterCitationUpdates();
  f.notify('add', [99, 2]);
  assert.equal(f.timers.size, 1);
  await f.flush(); assert.equal(f.prompts.length, 1);
  assert.deepEqual(f.errors, []);
  stop();
});

test('new-item observer batches papers, ignores attachments and existing-item edits, and handles a DOI supplied later', async () => {
  const f = await fixture([paper(1), paper(2), paper(3), paper(4, '')]);
  f.items[2].isRegularItem = () => false;
  const stop = f.context.spRegisterCitationUpdates();
  f.notify('add', [1]); f.notify('add', [2, 3, 4]);
  assert.equal(f.timers.size, 1);
  await f.flush(); assert.equal(f.prompts.length, 1);
  assert.match(String(f.prompts[0][2]), /2 new papers/);
  f.notify('modify', [1, 2]); assert.equal(f.timers.size, 0);
  f.items[3].doi = '10.1000/4'; f.notify('modify', [4]);
  await f.flush(); assert.equal(f.prompts.length, 2);
  f.notify('add', [1]); stop();
  assert.equal(f.timers.size, 0); assert.equal(f.unregistered, 1);
  f.notify('add', [1]); assert.equal(f.timers.size, 0);
});

test('a DOI cleared before a queued addition is checked can be supplied later without rechecking old papers', async () => {
  const f = await fixture();
  f.preferences.set('citations.onAdd', 'update');
  const stop = f.context.spRegisterCitationUpdates();
  f.notify('add', [1]);
  f.items[0].doi = '';
  f.notify('modify', [1]);
  await f.flush();
  assert.deepEqual(f.requests, []);
  f.items[0].doi = '10.1000/final';
  f.notify('modify', [1, 2]);
  await f.flush();
  f.notify('modify', [1, 2]);
  await f.flush();
  assert.deepEqual(f.requests, ['10.1000/final']);
  assert.deepEqual(f.errors, []);
  assert.equal(f.transactions, 1);
  stop();
});

test('relationship writes do not recursively trigger new-paper prompts', async () => {
  const f = await fixture(); f.preferences.set('citations.onAdd', 'update');
  const stop = f.context.spRegisterCitationUpdates();
  for (const item of f.items) item.save = async options => { item.saved.push(options); f.notify('modify', [item.id]); };
  f.notify('add', [1, 2]); await f.flush();
  assert.equal(f.transactions, 1); assert.equal(f.timers.size, 0); assert.equal(f.requests.length, 2);
  stop();
});

test('shutdown cancels an in-flight lookup, releases storage and makes queued work inert', async () => {
  const f = await fixture(); let complete: ((value: any) => void) | undefined;
  f.context.Zotero.HTTP.request = async () => new Promise(resolve => { complete = resolve; });
  const pending = f.context.spFetchCitationRelations();
  while (!complete) await new Promise(resolve => setImmediate(resolve));
  const queued = f.context.spFetchCitationRelations();
  f.context.addon.data.alive = false;
  const stopped = f.context.spShutdownCitations();
  complete({ response: { status: 'ok', message: { reference: [] } } });
  assert.equal(await pending, 'paused'); assert.equal(await queued, false); await stopped;
  assert.equal(f.transactions, 0); assert.equal(f.disposed, 1); assert.deepEqual(f.disk, {});
});

function holdTransaction(context: vm.Context) {
  let start!: () => void, release!: () => void;
  const ready = new Promise<void>(resolve => { start = resolve; });
  const lock = new Promise<void>(resolve => { release = resolve; });
  const execute = context.Zotero.DB.executeTransaction;
  context.Zotero.DB.executeTransaction = async operation => {
    start();
    await lock;
    await execute(operation);
  };
  return { ready, release };
}

test('a new paper can recover its DOI while a transaction waits or after the update finishes', async () => {
  for (const restoreEarly of [true, false]) {
    const f = await fixture();
    f.preferences.set('citations.onAdd', 'update');
    const stop = f.context.spRegisterCitationUpdates();
    const transaction = holdTransaction(f.context);
    f.notify('add', [1]);
    const updating = f.flush();
    await transaction.ready;
    f.items[0].doi = ''; f.notify('modify', [1, 2]);
    const restore = () => { f.items[0].doi = '10.1000/restored'; f.notify('modify', [1, 2]); };
    if (restoreEarly) restore();
    transaction.release(); await updating;
    assert.deepEqual(f.items[0].relatedItems, []);
    if (!restoreEarly) restore();
    await f.flush();
    assert.deepEqual(f.requests, ['10.1000/1', '10.1000/restored']);
    assert.deepEqual(f.items[0].relatedItems, ['KEY2']);
    f.items[0].doi = ''; f.notify('modify', [1]);
    f.items[0].doi = '10.1000/ordinary-edit'; f.notify('modify', [1, 2]);
    assert.equal(f.timers.size, 0);
    assert.deepEqual(f.errors, []);
    stop();
  }
});

test('a DOI lost during a lookup is retried only for a surviving new paper', async () => {
  const f = await fixture([paper(1), paper(2), paper(3)]);
  f.preferences.set('citations.onAdd', 'update');
  const stop = f.context.spRegisterCitationUpdates();
  const request = f.context.Zotero.HTTP.request;
  f.context.Zotero.HTTP.request = async (...args) => {
    const response = await request(...args);
    if (f.requests.length === 2) {
      f.items[0].doi = ''; f.items[2].doi = '';
      f.notify('modify', [1, 2, 3]);
      f.notify('delete', [3]);
    }
    return response;
  };
  f.notify('add', [1, 3]); await f.flush();
  assert.deepEqual(f.items[0].relatedItems, []);
  f.items[0].doi = '10.1000/final'; f.items[2].doi = '10.1000/removed';
  f.notify('modify', [1, 2, 3]); await f.flush();
  assert.deepEqual(f.requests, ['10.1000/1', '10.1000/3', '10.1000/final']);
  assert.deepEqual(f.items[0].relatedItems, ['KEY2']);
  assert.deepEqual(f.errors, []);
  stop();
});

test('pausing or shutting down while the database is busy defers cached and fetched pairs until resume', async () => {
  for (const shutdown of [false, true]) for (const cached of [false, true]) {
    const f = await fixture(undefined, cached ? { references: {
      '10.1000/1': { at: Date.now(), references: ['10.1000/2'] }
    } } : {});
    f.context.Services.prompt.confirm = () => true;
    const transaction = holdTransaction(f.context);
    const updating = f.context.spFetchCitationRelations({ scope: 'selected', itemIDs: [1] });
    await transaction.ready;
    if (shutdown) f.context.addon.data.alive = false;
    const stopping = shutdown ? f.context.spShutdownCitations() : f.context.spCancelCitationUpdate();
    transaction.release();
    assert.equal(await updating, 'paused');
    await stopping;
    assert.deepEqual(f.items.map(item => item.relatedItems), [[], []]);
    assert.deepEqual(f.items.map(item => item.saved.length), [0, 0]);
    assert.deepEqual(f.disk.updates[1].completed, ['10.1000/1']);
    assert.deepEqual(f.disk.references['10.1000/1'].references, ['10.1000/2']);
    const later = await fixture(f.items, f.disk);
    later.context.Services.prompt.confirm = () => true;
    assert.equal(await later.context.spFetchCitationRelations({ scope: 'resume' }), true);
    assert.deepEqual(later.requests, []);
    assert.deepEqual(later.items.map(item => item.relatedItems), [['KEY2'], ['KEY1']]);
    assert.equal(later.disk.updates[1], undefined);
  }
});

test('a queued transaction checks both DOI endpoints and keeps unaffected pairs', async () => {
  const f = await fixture([paper(1), paper(2), paper(3), paper(4)], { references: {
    '10.1000/1': { at: Date.now(), references: ['10.1000/2'] },
    '10.1000/3': { at: Date.now(), references: ['10.1000/2', '10.1000/4'] }
  } });
  f.context.Services.prompt.confirm = () => true;
  const transaction = holdTransaction(f.context);
  const updating = f.context.spFetchCitationRelations({ scope: 'selected', itemIDs: [1, 3] });
  await transaction.ready;
  f.items[0].doi = '10.1000/new-source';
  f.items[3].doi = '10.1000/new-target';
  transaction.release();
  assert.equal(await updating, true);
  assert.deepEqual(f.items.map(item => item.relatedItems), [[], ['KEY3'], ['KEY2'], []]);
  assert.deepEqual(f.context.addon.api.citationReport.edges, [{ source: 3, target: 2 }]);
  assert.equal(f.context.spCitationUpdatedItems.has(1), false);
  assert.equal(f.context.spCitationUpdatedItems.has(3), true);
  assert.deepEqual(f.disk.references['10.1000/1'].references, ['10.1000/2']);
});

test('an explicit manual link follows the selected items even if a DOI changes while waiting for the database', async () => {
  const f = await fixture();
  const transaction = holdTransaction(f.context);
  const saving = f.context.spAddManualCitation(1, 2);
  await transaction.ready;
  f.items[1].doi = '';
  transaction.release();
  assert.equal(await saving, true);
  assert.deepEqual(f.items.map(item => item.relatedItems), [['KEY2'], ['KEY1']]);
  assert.deepEqual(f.disk['manual:1'].KEY1, ['KEY2']);
});

test('manual linking stays responsive during a network lookup and survives its later results', async () => {
  const f = await fixture(); let complete: ((value: any) => void) | undefined;
  f.context.Zotero.HTTP.request = async () => new Promise(resolve => { complete = resolve; });
  const fetching = f.context.spFetchCitationRelations({ itemIDs: [1] });
  while (!complete) await new Promise(resolve => setImmediate(resolve));
  await f.context.spAddManualCitation(2, 1);
  assert.deepEqual((await f.context.spGetCitationGraph(f.items)).citationEdges, [{ source: 2, target: 1 }]);
  complete({ response: { status: 'ok', message: { reference: [{ DOI: '10.1000/2' }] } } });
  await fetching;
  assert.deepEqual((await f.context.spGetCitationGraph(f.items)).citationEdges, [{ source: 1, target: 2 }, { source: 2, target: 1 }]);
  assert.deepEqual(f.disk['manual:1'].KEY2, ['KEY1']);
});

test('a failed addition does not restore a removed native relation between two old papers', async () => {
  const f = await fixture([paper(1), paper(2), paper(3)], { references: {
    '10.1000/1': { at: 0, references: ['10.1000/2'] }
  } });
  f.preferences.set('citations.onAdd', 'update');
  f.context.Zotero.HTTP.request = async () => { throw new Error('HTTP 503'); };
  await f.context.spFetchCitationRelations({ reason: 'added', itemIDs: [3] });
  assert.deepEqual(f.items.map(item => item.saved.length), [0, 0, 0]);
  assert.deepEqual(f.context.addon.api.citationReport.edges, []);
  assert.equal(f.context.addon.api.citationReport.failures.length, 1);
  assert.deepEqual((await f.context.spGetCitationGraph(f.items)).citationEdges, [{ source: 1, target: 2 }]);
});

test('scoped lookups separate explicit selection from automatic deduplication and require consent before any writes', async () => {
  const f = await fixture([paper(1), paper(2), paper(3), paper(4, '10.1000/3')]);
  const prompts: string[] = [];
  f.context.Services.prompt.confirm = (_win, _name, message) => { prompts.push(message); return false; };
  assert.equal(await f.context.spFetchCitationRelations({ scope: 'selected', itemIDs: [] }), false);
  assert.equal(await f.context.spFetchCitationRelations({ scope: 'selected' }), false);
  assert.equal(prompts.length, 0);
  f.context.spCitationUpdatedItems.add(3);
  assert.equal(await f.context.spFetchCitationRelations({ scope: 'selected', itemIDs: [3] }), false);
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /Selected items/);
  assert.equal(f.transactions, 0); assert.deepEqual(f.requests, []); assert.deepEqual(f.disk, {});
  f.context.Services.prompt.confirm = () => true;
  await f.context.spFetchCitationRelations({ scope: 'selected', itemIDs: [3] });
  assert.deepEqual(f.requests, ['10.1000/3']);
  assert.deepEqual(f.items.map(item => item.saved.length), [0, 1, 1, 0]);
  assert.deepEqual(f.context.addon.api.citationReport.edges, [{ source: 3, target: 2 }]);
  await f.context.spFetchCitationRelations({ scope: 'view', itemIDs: [1, 3, 4] });
  assert.deepEqual(f.requests, ['10.1000/3', '10.1000/1']);
  assert.equal(f.context.addon.api.citationReport.requested, 2);
  assert.deepEqual(f.items[3].relatedItems, ['KEY2']);
});

test('pause cancels HTTP, persists completed batches and resumes by stable key and unchanged DOI after restart', async () => {
  const f = await fixture(Array.from({ length: 30 }, (_, i) => paper(i + 1)));
  f.context.Services.prompt.confirm = () => true;
  const active: boolean[] = [];
  const stop = f.context.spObserveCitationUpdate(value => active.push(value));
  let calls = 0, cancelled = false;
  let notify!: () => void;
  const ready = new Promise<void>(resolve => { notify = resolve; });
  f.context.Zotero.HTTP.request = async (_method, _url, options) => {
    if (++calls === 27) {
      return new Promise((_resolve, reject) => {
        options.cancellerReceiver(() => { cancelled = true; reject(new Error('cancelled')); });
        notify();
      });
    }
    return { response: { status: 'ok', message: { reference: [{ DOI: '10.1000/2' }] } } };
  };
  const query = f.context.spFetchCitationRelations({ scope: 'library' });
  await ready;
  assert.equal(Object.keys(f.disk.references).length, 25);
  f.context.spCancelCitationUpdate();
  assert.equal(await query, 'paused');
  stop();
  assert.equal(cancelled, true);
  assert.deepEqual(active, [false, true, false]);
  assert.equal(Object.keys(f.disk.references).length, 26);
  assert.equal(f.transactions, 0);
  f.disk.references['10.1000/1'].at = 0;
  f.items[27].doi = '10.1000/different';
  f.items[28].deleted = true;
  f.items[29].id = 300;
  f.items.push(paper(31));
  const reopened = await fixture(f.items, f.disk);
  reopened.context.Services.prompt.confirm = () => true;
  await reopened.context.spFetchCitationRelations({ scope: 'resume' });
  assert.deepEqual(reopened.requests, ['10.1000/27', '10.1000/30']);
  assert.equal(reopened.context.addon.api.citationReport.available, 28);
  assert.ok(f.items[0].relatedItems.includes('KEY2'));
  assert.ok(f.items[29].relatedItems.includes('KEY2'));
  await assert.rejects(reopened.context.spFetchCitationRelations({ scope: 'resume' }), /ui-error-citations-no-resume/);
});

test('manual direction and persistent Crossref exclusions are independent and preserve native associations', async () => {
  const items = [paper(1), paper(2), paper(3, '10.1000/2'), paper(4, '10.1000/1', 2)];
  const f = await fixture(items, { references: { '10.1000/1': { at: 0, references: ['10.1000/2'] } } });
  items[0].relatedItems = ['KEY2', 'OTHER']; items[1].relatedItems = ['KEY1'];
  await f.context.spAddManualCitation(1, 2);
  const flags = async ctx => structuredClone((await ctx.spGetCitationSources(items)).find(row => row.source === 1 && row.target === 2));
  assert.deepEqual(await flags(f.context), { source: 1, target: 2, manual: true, crossref: true, ignored: false });
  await f.context.spEditCitation(1, 2, 'ignore');
  assert.equal((await f.context.spGetCitationGraph(items)).citationEdges.length, 2);
  await f.context.spEditCitation(1, 2, 'reverse');
  assert.deepEqual((await f.context.spGetCitationGraph(items)).citationEdges, [{ source: 1, target: 3 }, { source: 2, target: 1 }]);
  await f.context.spEditCitation(2, 1, 'remove');
  assert.deepEqual(items.map(item => item.relatedItems), [['KEY2', 'OTHER'], ['KEY1'], [], []]);
  const later = await fixture(items, f.disk);
  await later.context.spFetchCitationRelations({ itemIDs: [1] });
  assert.deepEqual(await flags(later.context), { source: 1, target: 2, manual: false, crossref: true, ignored: true });
  assert.deepEqual((await later.context.spGetCitationGraph(items)).citationEdges, [{ source: 1, target: 3 }]);
  await later.context.spEditCitation(1, 2, 'restore');
  assert.deepEqual((await later.context.spGetCitationGraph(items)).citationEdges, [{ source: 1, target: 2 }, { source: 1, target: 3 }]);
  await later.context.spAddManualCitation(1, 2);
  await later.context.spEditCitation(1, 2, 'remove');
  assert.equal((await later.context.spGetCitationGraph(items)).citationEdges.length, 2);
  await assert.rejects(later.context.spEditCitation(1, 2, 'reverse'), /ui-error-citations-manual-missing/);
  await assert.rejects(later.context.spEditCitation(1, 4, 'ignore'), /ui-error-citation-select-two/);
});

test('manual citations and exclusions follow papers merged into another, on either side', async () => {
  const disk = { 'manual:1': { OLD1: ['KEY2'], KEY3: ['OLD1', 'KEY2'], KEY1: ['OLD1'] }, 'ignored:1': { KEY4: ['OLD2'] },
    references: { '10.1000/4': { at: 0, references: ['10.1000/2'] } } };
  const items = [paper(1), paper(2), paper(3), paper(4)];
  // A relation can also name an item of another library or one Zotero cannot resolve.
  items[0].replaces = ['zotero://1/OLD1', 'zotero://2/KEY3', 'unknown'];
  items[1].replaces = ['zotero://1/OLD2'];
  const f = await fixture(items, structuredClone(disk));
  const edges = [{ source: 1, target: 2 }, { source: 3, target: 1 }, { source: 3, target: 2 }];
  assert.deepEqual(structuredClone((await f.context.spGetCitationGraph(items)).citationEdges), edges);
  assert.deepEqual(structuredClone(await f.context.spGetCitationSources(items)), [
    { source: 4, target: 2, manual: false, crossref: true, ignored: true },
    ...edges.map(edge => ({ ...edge, manual: true, crossref: false, ignored: false }))]);
  // Undoing a merge gives both papers their own records back, so nothing is rewritten by reading.
  assert.deepEqual(f.disk, disk);
});

test('citations recorded before a merge can be reversed, removed, ignored and restored', async () => {
  const items = [paper(1), paper(2), paper(3)];
  items[0].replaces = ['zotero://1/OLD1']; items[1].replaces = ['zotero://1/OLD2'];
  const f = await fixture(items, { 'manual:1': { OLD1: ['OLD2', 'KEY3'], KEY1: ['KEY2'] }, 'ignored:1': { KEY1: ['OLD2'], OLD1: ['KEY2'] } });
  const flags = async () => structuredClone(await f.context.spGetCitationSources(items)).map(({ source, target, manual, ignored }) => [source, target, manual, ignored]);
  assert.deepEqual(await flags(), [[1, 2, true, true], [1, 3, true, false]]);
  await f.context.spEditCitation(1, 2, 'ignore');
  assert.deepEqual(f.disk['ignored:1'], { KEY1: ['OLD2'], OLD1: ['KEY2'] }, 'An exclusion that is already recorded is not repeated');
  await f.context.spEditCitation(1, 2, 'restore');
  assert.deepEqual(f.disk['ignored:1'], { KEY1: [], OLD1: [] });
  await f.context.spEditCitation(1, 2, 'reverse');
  assert.deepEqual(f.disk['manual:1'], { OLD1: ['KEY3'], KEY1: [], KEY2: ['KEY1'] });
  await f.context.spEditCitation(1, 3, 'remove');
  assert.deepEqual(await flags(), [[2, 1, true, false]]);
});

test('only libraries with an unfinished update are offered for resuming', async () => {
  const f = await fixture(undefined, { updates: { 7: { items: [], completed: [] } } });
  assert.deepEqual([...await f.context.spUnfinishedCitationLibraries([1, 7])], [7]);
  assert.deepEqual([...await (await fixture()).context.spUnfinishedCitationLibraries([1, 7])], []);
});

test('unreadable citation storage prevents native writes as well as network requests', async () => {
  const f = await fixture();
  f.context.LocalStorage = class extends f.context.LocalStorage { loadError = new Error('unreadable'); };
  await assert.rejects(f.context.spFetchCitationRelations(), /unreadable/);
  await assert.rejects(f.context.spAddManualCitation(1, 2), /unreadable/);
  assert.equal(f.transactions, 0); assert.equal(f.requests.length, 0);
});

test('a paused automatic addition resumes without replacing an earlier manual scope or restarting on graph entry', async () => {
  const disk = { updates: { '1': { items: [['KEY1', '10.1000/1']], completed: [] } } };
  const f = await fixture([paper(1), paper(2), paper(3)], disk);
  f.preferences.set('citations.onEmpty', 'update');
  f.preferences.set('citations.onAdd', 'update');
  await f.context.spPromptEmptyCitationGraph(1, () => true);
  assert.equal(f.requests.length, 0);
  const stop = f.context.spObserveCitationUpdate(active => { if (active) f.context.spCancelCitationUpdate(); });
  assert.equal(await f.context.spFetchCitationRelations({ reason: 'added', itemIDs: [3] }), 'paused');
  stop();
  const later = await fixture(f.items, disk);
  later.context.Services.prompt.confirm = () => true;
  await later.context.spFetchCitationRelations({ scope: 'resume' });
  assert.deepEqual(later.requests, ['10.1000/3']);
  await later.context.spFetchCitationRelations({ scope: 'resume' });
  assert.deepEqual(later.requests, ['10.1000/3', '10.1000/1']);
  await assert.rejects(later.context.spFetchCitationRelations({ scope: 'resume' }), /ui-error-citations-no-resume/);
});

test('a failed automatic addition and an earlier paused update both survive a restart', async () => {
  const f = await fixture([paper(1), paper(2), paper(3)], {
    updates: { '1': { items: [['KEY1', '10.1000/1']], completed: [] } }
  });
  f.preferences.set('citations.onAdd', 'update');
  f.context.Zotero.HTTP.request = async () => { throw new Error('HTTP 503'); };
  await f.context.spFetchCitationRelations({ reason: 'added', itemIDs: [3] });
  const later = await fixture(f.items, f.disk);
  later.context.Services.prompt.confirm = () => true;
  await later.context.spFetchCitationRelations({ scope: 'resume' });
  await later.context.spFetchCitationRelations({ scope: 'resume' });
  assert.deepEqual(later.requests, ['10.1000/3', '10.1000/1']);
  await assert.rejects(later.context.spFetchCitationRelations({ scope: 'resume' }), /ui-error-citations-no-resume/);
});

test('a failed lookup of a second copy invalidates an old completion marker for the same DOI', async () => {
  const doi = '10.1000/1';
  const f = await fixture([paper(1), paper(2), paper(3, doi)], {
    updates: { '1': { items: [['KEY1', doi]], completed: [doi] } },
    references: { [doi]: { at: 0, references: ['10.1000/2'] } }
  });
  f.preferences.set('citations.onAdd', 'update');
  f.context.Services.prompt.confirm = () => true;
  const request = f.context.Zotero.HTTP.request;
  f.context.Zotero.HTTP.request = async () => { throw new Error('HTTP 503'); };
  await f.context.spFetchCitationRelations({ reason: 'added', itemIDs: [3] });
  await f.context.spFetchCitationRelations({ scope: 'resume' });
  await f.context.spFetchCitationRelations({ scope: 'resume' });
  assert.equal(f.transactions, 0);
  f.context.Zotero.HTTP.request = request;
  await f.context.spFetchCitationRelations({ scope: 'resume' });
  await f.context.spFetchCitationRelations({ scope: 'resume' });
  assert.deepEqual(f.requests, [doi]);
  assert.deepEqual(f.items[0].relatedItems, ['KEY2']);
  assert.deepEqual(f.items[2].relatedItems, ['KEY2']);
});

test('overlapping failed additions retain each key, retry each DOI once and rotate past a partial failure', async () => {
  const f = await fixture([paper(1), paper(2), paper(3), paper(4), paper(5, '10.1000/4'), paper(6)], {
    updates: { '1': { items: [['KEY1', '10.1000/1']], completed: [] } }
  });
  f.preferences.set('citations.onAdd', 'update');
  const response = { response: { status: 'ok', message: { reference: [{ DOI: '10.1000/2' }] } } };
  f.context.Zotero.HTTP.request = async (_method, url) => {
    if (decodeURIComponent(url).endsWith('/2')) return response;
    throw new Error('HTTP 503');
  };
  for (const itemIDs of [[2, 3], [3, 4], [5, 6]]) {
    await f.context.spFetchCitationRelations({ reason: 'added', itemIDs });
  }
  const head = f.disk.updates['1'];
  assert.equal(head.earlier.earlier, undefined);
  assert.deepEqual(head.items.map(([key]) => key), ['KEY3', 'KEY4', 'KEY5', 'KEY6']);
  const later = await fixture(f.items, f.disk);
  later.context.Services.prompt.confirm = () => true;
  const request = later.context.Zotero.HTTP.request;
  later.context.Zotero.HTTP.request = async (method, url) => {
    const result = await request(method, url);
    if (decodeURIComponent(url).endsWith('/4')) throw new Error('HTTP 503');
    return result;
  };
  await later.context.spFetchCitationRelations({ scope: 'resume' });
  assert.deepEqual(later.requests, ['10.1000/3', '10.1000/4', '10.1000/6']);
  later.context.Zotero.HTTP.request = request;
  await later.context.spFetchCitationRelations({ scope: 'resume' });
  assert.deepEqual(later.requests.slice(-1), ['10.1000/1']);
  await later.context.spFetchCitationRelations({ scope: 'resume' });
  assert.deepEqual(later.requests, ['10.1000/3', '10.1000/4', '10.1000/6', '10.1000/1', '10.1000/4']);
  assert.equal(later.context.addon.api.citationReport.requested, 1);
  assert.deepEqual(later.items.slice(3, 5).map(item => item.relatedItems), [['KEY2'], ['KEY2']]);
  await assert.rejects(later.context.spFetchCitationRelations({ scope: 'resume' }), /ui-error-citations-no-resume/);
});

test('a Crossref self-reference never joins two copies of one DOI, while a manual link stays available', () => {
  const items = [paper(1, '10.1000/a'), paper(2, 'https://doi.org/10.1000/A')];
  const refs = new Map([['10.1000/a', ['10.1000/A']]]);
  assert.deepEqual(spCitationGraph(items, refs).citationEdges, []);
  assert.deepEqual(spCitationGraph(items, refs, new Map([['1/KEY1', ['KEY2']]])).citationEdges, [{ source: 1, target: 2 }]);
});

test('the new-item observer uses a stable timer after its startup window closes', async () => {
  const f = await fixture();
  Object.defineProperty(f.context.Services, 'appShell', { get: () => { throw new Error('no hidden DOM window'); } });
  f.context.Zotero.getMainWindow = () => ({ setTimeout: () => { throw new Error('window closed'); } });
  f.preferences.set('citations.onAdd', 'update');
  const stop = f.context.spRegisterCitationUpdates();
  f.notify('add', [1]); await f.flush();
  assert.deepEqual(f.requests, ['10.1000/1']);
  f.notify('add', [2]); stop();
  assert.equal(f.timers.size, 0);
});

test('a deleted or failing paused addition cannot strand the earlier manual scope', async () => {
  for (const deleted of [true, false]) {
    const disk = { updates: { '1': { items: [['KEY3', '10.1000/3']], completed: [],
      earlier: { items: [['KEY1', '10.1000/1']], completed: [] } } } };
    const f = await fixture([paper(1), paper(2), paper(3)], disk);
    f.context.Services.prompt.confirm = () => true;
    f.items[2].deleted = deleted;
    if (!deleted) {
      const request = f.context.Zotero.HTTP.request;
      f.context.Zotero.HTTP.request = async () => { throw new Error('HTTP 503'); };
      await f.context.spFetchCitationRelations({ scope: 'resume' });
      f.context.Zotero.HTTP.request = request;
    }
    await f.context.spFetchCitationRelations({ scope: 'resume' });
    assert.deepEqual(f.requests, ['10.1000/1']);
    if (!deleted) {
      await f.context.spFetchCitationRelations({ scope: 'resume' });
      assert.deepEqual(f.requests, ['10.1000/1', '10.1000/3']);
    }
    await assert.rejects(f.context.spFetchCitationRelations({ scope: 'resume' }), /ui-error-citations-no-resume/);
  }
});

async function realStorageFixture() {
  const f = await fixture();
  const writes: string[] = [];
  const ctx: vm.Context = { window: f.context.window, getPref: () => false, Zotero: {
    File: { putContentsAsync: async (_name, text) => { writes.push(text); } }
  } };
  vm.runInNewContext(await script(new URL('../src/upstream/platform/persistence/storage.ts', import.meta.url)), ctx);
  const instance = Object.assign(Object.create(ctx.LocalStorage.prototype), {
    cache: {}, filename: 'fixture.json', lock: { promise: Promise.resolve() }, writeVersion: 0, disposed: false
  });
  f.context.LocalStorage = class { constructor() { return instance; } };
  return { ...f, instance, writes, file: ctx.Zotero.File };
}

test('failed manual edits never reach native relations, a later successful write or shutdown', async () => {
  const f = await realStorageFixture();
  const write = f.file.putContentsAsync;
  f.file.putContentsAsync = async () => { throw new Error('disk full'); };
  await assert.rejects(f.context.spAddManualCitation(1, 2), /disk full/);
  assert.deepEqual(f.items.map(item => item.relatedItems), [[], []]);
  f.file.putContentsAsync = write;
  await f.context.spAddManualCitation(1, 2);
  f.file.putContentsAsync = async () => { throw new Error('disk full'); };
  await assert.rejects(f.context.spEditCitation(1, 2, 'reverse'), /disk full/);
  await assert.rejects(f.context.spEditCitation(1, 2, 'remove'), /disk full/);
  assert.deepEqual((await f.context.spGetCitationGraph(f.items)).citationEdges, [{ source: 1, target: 2 }]);
  f.file.putContentsAsync = write;
  await f.context.spEditCitation(1, 2, 'ignore');
  await f.context.spShutdownCitations();
  assert.equal(f.writes.length, 2);
  assert.deepEqual(JSON.parse(f.writes.at(-1)!), { 'manual:1': { KEY1: ['KEY2'] }, 'ignored:1': { KEY1: ['KEY2'] } });
});

test('native transaction failure restores the previous manual direction on disk', async () => {
  const f = await realStorageFixture();
  await f.context.spAddManualCitation(1, 2);
  f.context.Zotero.DB.executeTransaction = async () => { throw new Error('database locked'); };
  await assert.rejects(f.context.spEditCitation(1, 2, 'reverse'), /database locked/);
  assert.deepEqual(JSON.parse(f.writes.at(-1)!), { 'manual:1': { KEY1: ['KEY2'] } });
  assert.deepEqual((await f.context.spGetCitationGraph(f.items)).citationEdges, [{ source: 1, target: 2 }]);
});

test('a staged write remains invisible and does not overwrite concurrent regular or batch writes', async () => {
  const f = await realStorageFixture();
  const storage = f.instance, write = f.file.putContentsAsync;
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  f.file.putContentsAsync = async (name, text) => { await held; await write(name, text); };
  const item = { key: 'A' };
  const first = storage.setAndFlush([{ item, key: 'value', value: 1 }]);
  await new Promise(resolve => setImmediate(resolve));
  const second = storage.setAndFlush([{ item, key: 'second', value: true }]);
  const regular = storage.set(item, 'value', 2);
  assert.equal(storage.get(item, 'value'), undefined);
  release();
  await Promise.all([first, second, regular]);
  await storage.dispose();
  assert.deepEqual(JSON.parse(f.writes.at(-1)!), { A: { value: 2, second: true } });
});

test('a failed save removes only new unsaved native links and rolls back the manual record', async () => {
  const f = await realStorageFixture();
  f.items[0].relatedItems = ['KEY2', 'OTHER'];
  f.items[1].save = async () => { throw new Error('save rejected'); };
  await assert.rejects(f.context.spAddManualCitation(1, 2), /save rejected/);
  assert.deepEqual(f.items.map(item => item.relatedItems), [['KEY2', 'OTHER'], []]);
  assert.deepEqual(JSON.parse(f.writes.at(-1)!), {});
});

test('repeated paused additions retain a bounded checkpoint and preserve all scopes', async () => {
  const disk: Record<string, any> = { updates: { '1': { items: [['KEY1', '10.1000/1']], completed: [] } } };
  const f = await fixture([paper(1), paper(2), paper(3), paper(4)], disk);
  f.preferences.set('citations.onAdd', 'update');
  const stop = f.context.spObserveCitationUpdate(active => { if (active) f.context.spCancelCitationUpdate(); });
  for (const id of [2, 3, 4]) await f.context.spFetchCitationRelations({ reason: 'added', itemIDs: [id] });
  stop();
  assert.equal(disk.updates['1'].earlier.earlier, undefined);
  f.context.Services.prompt.confirm = () => true;
  await f.context.spFetchCitationRelations({ scope: 'resume' });
  assert.deepEqual(f.requests, ['10.1000/2', '10.1000/3', '10.1000/4']);
  await f.context.spFetchCitationRelations({ scope: 'resume' });
  assert.deepEqual(f.requests.slice(-1), ['10.1000/1']);
});
