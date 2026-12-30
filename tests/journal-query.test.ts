import { testGetString, testGetErrorMessage } from './localization.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { script } from './source.mts';
import { domFixture } from './dom-fixture.ts';
import { journalHost } from './journal-host.ts';
import * as journals from '../src/core/journals.ts';
import * as manual from '../src/core/manualRanks.ts';
import * as history from '../src/core/journalHistory.ts';

const normalize = journals.spNormalizeJournalName;
const response = (all: Record<string, unknown>) => ({ data: { officialRank: { all } } });
const plain = value => JSON.parse(JSON.stringify(value));
const root = new URL('../src/', import.meta.url);
const retryDelay = 10 * 60_000, providerPause = 30 * 60_000;
const refused = (status: number) => () => { throw Object.assign(new Error(`HTTP ${status}`), { status }); };

test('query-only settings persist across bilingual names, preserve overrides and can be cleared', () => {
  const names = journals.spPublicationNames('Acta Psychologica Sinica');
  const aliases = { 'New Journal': ['新期刊'] };
  let records = manual.spSaveManualRankRecord('{}', names, {}, normalize, ' New Journal ');
  assert.deepEqual(journals.spJournalQuery('心理学报', aliases, JSON.stringify(records)).names, ['New Journal', '新期刊']);
  records = manual.spSaveManualRankRecord(records, names, { sciif: '3' }, normalize);
  assert.equal(manual.spManualRankRecord(records, names, normalize)!.queryTitle, 'New Journal');
  records = manual.spSaveManualRankRecord(records, names, { sciif: '3' }, normalize, '');
  assert.equal(manual.spManualRankRecord(records, names, normalize)!.queryTitle, undefined);
  assert.equal(manual.spManualRankRecord(records, names, normalize)!.fields.sciif, '3');
  records = manual.spSaveManualRankRecord(records, names, {}, normalize, '');
  assert.deepEqual(records, {});
  assert.throws(() => manual.spSaveManualRankRecord('{}', names, {}, normalize, 'A\nB'), { message: 'ui-error-single-journal' });
});

test('rank merging distinguishes conflicts from equivalent numbers, case and missing fields', () => {
  const same = journals.spMergeRanks([
    { name: 'English', response: response({ sciif: '2.00', sci: 'Q1' }) },
    { name: '中文', response: response({ sciif: 2, sci: ' q1 ', pku: '北核', ssci: 'Q2' }) }
  ]);
  assert.deepEqual(same.conflicts, []);
  assert.deepEqual(same.rank, { sciif: '2.00', sci: 'Q1', pku: '北核', ssci: 'Q2' });
  const clash = journals.spMergeRanks([
    { name: 'New', response: response({ sciif: 3, ssci: 'Q1' }) },
    { name: 'Alias', response: { data: { officialRank: { all: { sciif: 2 } }, customRank: {
      rank: ['x&&&1'], rankInfo: [{ uuid: 'x', abbName: 'ssci', oneRankText: 'Q2' }]
    } } } }
  ]);
  assert.equal(clash.rank.sciif, '3');
  assert.deepEqual(clash.conflicts.map(c => c.field), ['sciif', 'ssci']);
  assert.equal(clash.conflicts[1].values[1].kind, 'custom');
});

async function fixture(prefs: Record<string, unknown> = {}) {
  const values: Record<string, unknown> = { 'publicationTagsColumn.source': 'easyscholar',
    'publicationTagsColumn.aliases': '{}', 'publicationTagsColumn.manualRanks': '{}',
    'easyscholar.secretKey': 'TEST', 'garden.apiKey': 'TEST', ...prefs };
  const cache = new Map<string, Record<string, Record<string, unknown>>>(), notices: Array<{ title: string; lines: Array<{ text: string }> }> = [], calls: string[] = [];
  const storage = { lock: { promise: Promise.resolve() },
    get: (item, key) => cache.get(item.key)?.[key],
    setAndFlush: async (entries: Array<{ item: { key: string }; key: string; value: unknown }>) => {
      for (const { item, key, value } of entries) {
        if (!cache.has(item.key)) cache.set(item.key, {});
        cache.get(item.key)![key] = value as Record<string, unknown>;
      }
    } };
  const handlers = new Map<string, () => unknown | Promise<unknown>>();
  const ctx: vm.Context = { ...journalHost(), ...journals, ...manual, ...history, getPref: key => values[key], setPref: (key, value) => values[key] = value,
    getString: testGetString, getErrorMessage: testGetErrorMessage, addon: { api: { journalStorage: storage } },
    ztoolkit: { ProgressWindow: class {
      lines: Array<{ text: string }> = []; constructor(title) { notices.push({ title, lines: this.lines }); }
      show() { return this; } createLine(line) { this.lines.push(line); return this; }
    } }, window: { alert: assert.fail },
    Zotero: { getMainWindows: () => [], locale: 'en', HTTP: { request: async (_method, _url, options) => {
      const name = JSON.parse(options.body).items[0].query; calls.push(name); return handlers.get(name)?.();
    } } },
    showPublicationTagsError() {},
    publicationRequestScheduler: { run: (_key, fn) => fn() },
    easyScholar: { get: async url => { const name = new URL(url).searchParams.get('publicationName')!; calls.push(name); return handlers.get(name)?.(); } }
  };
  for (const file of ['app/journalLookup.ts', 'app/ui.ts', 'upstream/utils/publicationTagUpdatePolicy.ts']) vm.runInNewContext(await script(new URL(file, root)), ctx);
  for (const fn of ['updatePublicationTags', 'getGardenJournalRank', 'getHTTPStatus']) vm.runInNewContext(await script(new URL('upstream/utils/base.ts', root), fn), ctx);
  let time = 0;
  ctx.publicationTagUpdateBackoff = new ctx.PublicationTagUpdateBackoff(retryDelay, providerPause, { now: () => time });
  const setQuery = (title, queryTitle, fields = {}) => values['publicationTagsColumn.manualRanks'] = JSON.stringify(
    manual.spSaveManualRankRecord(values['publicationTagsColumn.manualRanks'], journals.spPublicationNames(title, values['publicationTagsColumn.aliases']), fields, normalize, queryTitle));
  return { ctx, values, cache, storage, notices, calls, handlers, setQuery, now: () => time, advance: (ms: number) => { time += ms; },
    run: (title, trigger = 'automatic') => ctx.updatePublicationTags(storage, title, trigger) };
}

test('Human Nature uses the full query title, keeps its original cache key and works with manual overrides disabled', async () => {
  const f = await fixture({ 'function.manualJournalRanks.enable': false });
  const full = 'Human Nature-An Interdisciplinary Biosocial Perspective';
  f.setQuery('Human Nature', full);
  f.handlers.set(full, () => response({ sciif: 2, ssci: 'Q1' }));
  await f.run('Human Nature');
  assert.deepEqual(f.calls, [full]);
  assert.deepEqual(plain(f.cache.get('Human Nature')!.rank), { sciif: '2', ssci: 'Q1' });
  assert.equal(f.cache.has(full), false);
  f.setQuery('Human Nature', '');
  assert.equal(f.ctx.spGetAutomaticJournalRanks(f.storage, 'Human Nature'), undefined);
  f.handlers.set('Human Nature', () => response({}));
  await f.run('Human Nature');
  assert.deepEqual(plain(f.ctx.spGetAutomaticJournalRanks(f.storage, 'Human Nature')), {});
});

test('automatic conflict notices deduplicate concurrent and repeated queries but report changed or recurring conflicts', async () => {
  const f = await fixture({ 'publicationTagsColumn.aliases': JSON.stringify({ A: ['B'] }) });
  let secondary = '3';
  f.handlers.set('A', () => response({ sciif: '2', ssci: 'Q1' }));
  f.handlers.set('B', () => response({ sciif: secondary, pku: '北核' }));
  await Promise.all([f.run('A'), f.run('A')]); assert.equal(f.notices.length, 1);
  await f.run('A'); assert.equal(f.notices.length, 1);
  secondary = '4'; await f.run('A'); assert.equal(f.notices.length, 2);
  secondary = '2'; await f.run('A'); assert.equal(f.notices.length, 2);
  secondary = '4'; await f.run('A'); assert.equal(f.notices.length, 3);
  f.setQuery('A', '', { sciif: '5' }); await f.run('A', 'context-menu');
  assert.equal(f.notices.length, 4);
  assert.match(f.notices.at(-1)!.lines[1].text, /A = 2.*B = 4.*Using 5 \(Manual\)/);
  assert.equal(f.ctx.spGetJournalLookup(f.storage, 'A').conflicts.length, 1);
});

test('changing a query hides stale cache and discards an older in-flight result', async () => {
  const f = await fixture();
  let finish!: (value: unknown) => void;
  const delayed = new Promise(resolve => finish = resolve);
  f.handlers.set('Old', () => delayed); f.handlers.set('New', () => response({ sciif: 7 }));
  const old = f.run('Old');
  f.setQuery('Old', 'New');
  await f.run('Old'); finish(response({ sciif: 2 })); await old;
  assert.equal(f.ctx.spGetAutomaticJournalRanks(f.storage, 'Old').sciif, '7');
  assert.deepEqual(plain(f.ctx.spGetJournalLookup(f.storage, 'Old').names), ['New']);
  f.setQuery('Old', 'Missing');
  assert.equal(f.ctx.spGetAutomaticJournalRanks(f.storage, 'Old'), undefined);
  await f.run('Old'); assert.equal(f.cache.get('Old')!.rank['sciif'], '7');
  assert.equal(f.ctx.spGetAutomaticJournalRanks(f.storage, 'Old'), undefined);
});

test('partial renamed queries preserve only cache from the same query and record failed aliases', async () => {
  const f = await fixture({ 'publicationTagsColumn.aliases': JSON.stringify({ New: ['新刊'] }) });
  await f.storage.setAndFlush([{ item: { key: 'Old' }, key: 'rank', value: { sciif: '1', pku: 'Old label' } }]);
  f.setQuery('Old', 'New');
  f.handlers.set('New', () => response({ sciif: '8' }));
  f.handlers.set('新刊', () => { throw new Error('network'); });
  await f.run('Old');
  assert.deepEqual(plain(f.cache.get('Old')!.rank), { sciif: '8' });
  assert.deepEqual(plain(f.ctx.spGetJournalLookup(f.storage, 'Old').failedNames), ['新刊']);
});

test('Garden uses the same query-title and conflict policy', async () => {
  const f = await fixture({ 'publicationTagsColumn.source': 'garden', 'publicationTagsColumn.aliases': JSON.stringify({ New: ['Alias'] }) });
  f.setQuery('Old', 'New');
  for (const [name, value] of [['New', 'Q1'], ['Alias', 'Q2']]) f.handlers.set(name, () => ({ status: 200, response: {
    results: [{ matched: true, labels: [{ name: 'JCR', value }, { name: 'IF', value: 2 }] }]
  } }));
  await f.run('Old');
  assert.deepEqual(f.calls, ['New', 'Alias']);
  assert.equal(f.cache.get('Old')!.rank['JCR'], 'Q1'); assert.equal(f.notices.length, 1);
  assert.equal(f.ctx.spGetJournalLookup(f.storage, 'Old').conflicts[0].field, 'JCR');
});

test('publication tag backoff delays failed journals, pauses refusing providers and forgets expired entries', async () => {
  const ctx: vm.Context = {}; let time = 0;
  vm.runInNewContext(await script(new URL('upstream/utils/publicationTagUpdatePolicy.ts', root)), ctx);
  const backoff = new ctx.PublicationTagUpdateBackoff(600, 1800, { now: () => time });
  const a = { provider: 'easyscholar', identity: 'a' }, b = { provider: 'easyscholar', identity: 'b' }, c = { provider: 'garden', identity: 'c' };
  backoff.recordFailure(a);
  assert.deepEqual([backoff.allows(a), backoff.allows(b)], [false, true]);
  time = 599; assert.equal(backoff.allows(a), false);
  time = 600; assert.equal(backoff.allows(a), true); assert.equal(backoff.retryAt.size, 0);
  backoff.recordFailure(a); backoff.recordSuccess(a); assert.equal(backoff.allows(a), true);
  for (const status of [0, 404, 500]) backoff.recordProviderStatus('easyscholar', status);
  assert.equal(backoff.allows(b), true);
  for (const status of [401, 403, 429]) {
    backoff.recordProviderStatus('easyscholar', status);
    assert.deepEqual([backoff.allows(a), backoff.allows(b), backoff.allows(c)], [false, false, true]);
    time += 1800; assert.equal(backoff.allows(b), true); assert.equal(backoff.pausedUntil.size, 0);
  }
});

test('automatic lookups skip a journal whose lookup failed until the retry delay passes', async () => {
  const f = await fixture();
  f.handlers.set('Sleep', () => { throw new Error('network'); });
  f.handlers.set('Other', () => response({ sciif: 2 }));
  await f.run('Sleep'); await f.run('Sleep');
  assert.deepEqual(f.calls, ['Sleep']);
  await f.run('Other'); assert.deepEqual(f.calls, ['Sleep', 'Other']);
  f.advance(retryDelay - 1); await f.run('Sleep'); assert.deepEqual(f.calls, ['Sleep', 'Other']);
  f.handlers.set('Sleep', () => response({ sciif: 4 }));
  f.advance(1); await f.run('Sleep'); assert.deepEqual(f.calls, ['Sleep', 'Other', 'Sleep']);
  assert.equal(f.cache.get('Sleep')!.rank['sciif'], '4');
});

test('a provider answering 401, 403 or 429 pauses its automatic lookups but not the other provider', async () => {
  for (const status of [401, 403, 429]) {
    const f = await fixture();
    f.handlers.set('A', refused(status)); f.handlers.set('B', () => response({ sciif: 1 }));
    f.handlers.set('C', () => ({ status: 200, response: { results: [{ matched: true, labels: [{ name: 'IF', value: 2 }] }] } }));
    await f.run('A'); await f.run('B');
    assert.deepEqual(f.calls, ['A'], `HTTP ${status}`);
    f.values['publicationTagsColumn.source'] = 'garden';
    await f.run('C'); assert.deepEqual(f.calls, ['A', 'C']);
    f.values['publicationTagsColumn.source'] = 'easyscholar';
    f.advance(providerPause); await f.run('B'); assert.deepEqual(f.calls, ['A', 'C', 'B']);
  }
  const f = await fixture();
  f.handlers.set('A', refused(500)); f.handlers.set('B', () => response({ sciif: 1 }));
  await f.run('A'); await f.run('B'); assert.deepEqual(f.calls, ['A', 'B']);
});

test('manual lookups ignore backoffs and a successful one lets automatic lookups of the journal run again', async () => {
  const f = await fixture();
  f.handlers.set('A', () => { throw new Error('network'); });
  await f.run('A'); await f.run('A'); assert.deepEqual(f.calls, ['A']);
  f.handlers.set('A', () => response({ sciif: 3 }));
  await f.run('A', 'column-click'); assert.deepEqual(f.calls, ['A', 'A']);
  await f.run('A'); assert.deepEqual(f.calls, ['A', 'A', 'A']);
  f.handlers.set('B', refused(403)); await f.run('B');
  f.handlers.set('B', () => response({ sciif: 5 }));
  for (const trigger of ['context-menu', 'column-click', 'settings']) await f.run('B', trigger);
  assert.deepEqual(f.calls, ['A', 'A', 'A', 'B', 'B', 'B', 'B']);
  assert.equal(f.cache.get('B')!.rank['sciif'], '5');
});

test('a throttled provider drops queued automatic requests, but a queued manual request for the same journal still runs', async () => {
  const f = await fixture();
  vm.runInNewContext(await script(new URL('upstream/utils/rateLimitedRequestScheduler.ts', root)), f.ctx);
  // Waiting on a timer lets the throttled answer be handled before the next queued request starts.
  f.ctx.publicationRequestScheduler = new f.ctx.RateLimitedRequestScheduler(600, { now: f.now,
    delay: (ms: number) => new Promise(resolve => setTimeout(() => resolve(f.advance(ms)))) });
  f.handlers.set('A', refused(429)); f.handlers.set('B', () => response({ sciif: 1 }));
  await Promise.all([f.run('A'), f.run('B'), f.run('C'), f.run('B', 'context-menu')]);
  assert.deepEqual(f.calls, ['A', 'B']);
  assert.equal(f.cache.get('B')!.rank['sciif'], '1');
});

async function queuedFixture() {
  const f = await fixture();
  vm.runInNewContext(await script(new URL('upstream/utils/rateLimitedRequestScheduler.ts', root)), f.ctx);
  f.ctx.publicationRequestScheduler = new f.ctx.RateLimitedRequestScheduler(600, { now: f.now, delay: f.advance });
  return f;
}

test('queued lookups recheck settings, query, account and storage before contacting a provider', async () => {
  for (const change of ['disable', 'provider', 'query', 'account', 'close', 'dispose']) {
    const f = await queuedFixture();
    f.handlers.set('Sleep', () => response({ sciif: 4 }));
    const pending = f.run('Sleep');
    if (change === 'disable') f.values['publicationTagsColumn.automaticUpdates'] = false;
    if (change === 'provider') f.values['publicationTagsColumn.source'] = 'garden';
    if (change === 'query') f.setQuery('Sleep', 'Other');
    if (change === 'account') f.values['easyscholar.secretKey'] = 'NEW';
    if (change === 'close') await f.ctx.spCloseJournalStorage(Object.assign(f.storage, { async dispose() {} }));
    if (change === 'dispose') Object.assign(f.storage, { disposed: true });
    await pending;
    assert.deepEqual(f.calls, [], change);
    assert.equal(f.cache.size, 0, change);
    if (change === 'disable') {
      await f.run('Sleep', 'settings');
      assert.deepEqual(f.calls, ['Sleep']);
      assert.equal(f.cache.get('Sleep')!.rank.sciif, '4');
    }
  }
});

test('a shared provider request still serves each journal with a current query', async () => {
  for (const changed of ['First', 'Second']) {
    const f = await queuedFixture();
    f.setQuery('First', 'Shared'); f.setQuery('Second', 'Shared');
    f.handlers.set('Shared', () => response({ sciif: 4 }));
    const pending = Promise.all([f.run('First'), f.run('Second')]);
    f.setQuery(changed, 'Other');
    await pending;
    assert.deepEqual(f.calls, ['Shared']);
    assert.equal(f.cache.has(changed), false);
    assert.equal(f.cache.get(changed === 'First' ? 'Second' : 'First')!.rank.sciif, '4');
  }
});

test('turning off automatic updates discards a pending response and skips remaining aliases', async () => {
  const f = await fixture({ 'publicationTagsColumn.aliases': JSON.stringify({ Sleep: ['Other'] }) });
  f.handlers.set('Sleep', () => response({ sciif: 4 }));
  const pending = f.run('Sleep');
  f.values['publicationTagsColumn.automaticUpdates'] = false;
  await pending;
  assert.deepEqual(f.calls, ['Sleep']);
  assert.equal(f.cache.size, 0);
});

test('an invalidated lookup cannot commit after waiting for the journal storage lock', async () => {
  for (const change of ['disable', 'close']) {
    const f = await fixture();
    f.handlers.set('Sleep', () => response({ sciif: 4 }));
    let unlock!: () => void;
    f.storage.lock.promise = new Promise<void>(resolve => unlock = resolve);
    const pending = f.run('Sleep');
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.deepEqual(f.calls, ['Sleep']);
    const closing = change === 'close' && f.ctx.spCloseJournalStorage(Object.assign(f.storage, { async dispose() {} }));
    if (change === 'disable') f.values['publicationTagsColumn.automaticUpdates'] = false;
    unlock();
    await Promise.all([pending, closing]);
    assert.equal(f.cache.size, 0, change);
  }
});

test('EasyScholar keeps credential URLs out of Zotero HTTP logs and preserves refusal codes', async () => {
  const f = await fixture();
  f.ctx.AbortSignal = AbortSignal;
  const requests: string[] = [];
  let logged = false;
  f.ctx.Zotero.HTTP.request = () => { logged = true; };
  f.ctx.window.fetch = async (url, options) => {
    requests.push(url);
    assert.equal(options.cache, 'no-store');
    assert.equal(options.credentials, 'omit');
    assert.equal(options.referrerPolicy, 'no-referrer');
    assert.equal(options.redirect, 'error');
    assert.ok(options.signal instanceof AbortSignal);
    return { status: 401 };
  };
  vm.runInNewContext(await script(new URL('upstream/utils/rateLimitedRequestScheduler.ts', root)), f.ctx);
  vm.runInNewContext(await script(new URL('upstream/utils/base.ts', root)), f.ctx);
  await f.run('Sleep');
  await f.run('Other');
  assert.equal(logged, false);
  assert.equal(requests.length, 1, 'The 401 should pause requests for this account');
  assert.equal(new URL(requests[0]).searchParams.get('secretKey'), 'TEST');
  await assert.rejects(f.ctx.easyScholar.get(requests[0]), error =>
    (error as { status: number }).status === 401 && !String(error).includes('TEST'));
});

test('Garden lets throttling reach the backoff instead of being retried inside Zotero', async () => {
  const f = await fixture({ 'publicationTagsColumn.source': 'garden' });
  const options: Array<{ noRetryOnThrottle?: boolean }> = [];
  f.ctx.Zotero.HTTP.request = async (_method, _url, requestOptions) => {
    options.push(requestOptions);
    return { status: 200, response: { results: [{ matched: true, labels: [] }] } };
  };
  await f.run('B');
  assert.deepEqual(options.map(o => o.noRetryOnThrottle), [true]);
});

test('Requests.get passes request options on to Zotero.HTTP.request', async () => {
  const seen: Array<{ headers: Record<string, string> }> = [];
  const ctx: vm.Context = { spRedactURL: String, ztoolkit: { log() {} }, Zotero: { debug() {}, HTTP: { request: async (_method, _url, options) => { seen.push(options); return { status: 200, response: {} }; } } } };
  vm.runInNewContext(await script(new URL('upstream/utils/requests.ts', root)), ctx);
  await new ctx.Requests().get('https://example.org/', 'json', { A: '1' }, true, { noRetryOnThrottle: true });
  assert.deepEqual({ ...seen[0], headers: { ...seen[0].headers } }, { responseType: 'json', headers: { A: '1' }, noRetryOnThrottle: true });
});

test('manual EasyScholar refreshes reach HTTP, coalesce in flight and recover after a malformed HTTP 200', async () => {
  const f = await fixture();
  const replies = [response({ sciif: 2 }), response({ sciif: 7 }), response({ sciif: 8 }),
    { data: { officialRank: { all: [] } } }, response({ sciif: 9 })];
  f.ctx.AbortSignal = AbortSignal;
  f.ctx.window.fetch = async url => {
    assert.equal(new URL(url).searchParams.get('publicationName'), 'Sleep');
    return { status: 200, json: async () => replies.shift() };
  };
  f.ctx.Zotero.Promise = { delay: async () => {} };
  for (const file of ['rateLimitedRequestScheduler', 'base']) {
    vm.runInNewContext(await script(new URL(`upstream/utils/${file}.ts`, root)), f.ctx);
  }
  const current = () => f.ctx.spGetAutomaticJournalRanks(f.storage, 'Sleep')?.sciif;
  await f.run('Sleep'); assert.equal(current(), '2');
  await Promise.all([f.run('Sleep', 'settings'), f.run('Sleep', 'context-menu')]);
  assert.equal(current(), '7');
  await f.run('Sleep', 'column-click'); assert.equal(current(), '8');
  const previous = f.ctx.spGetJournalLookup(f.storage, 'Sleep');
  assert.equal(await f.run('Sleep', 'settings'), undefined);
  assert.equal(current(), '8');
  assert.equal(f.ctx.spGetJournalLookup(f.storage, 'Sleep'), previous);
  await f.run('Sleep', 'context-menu');
  assert.equal(current(), '9'); assert.equal(replies.length, 0);
});

test('a late automatic answer cannot overwrite an explicit refresh for the same journal', async () => {
  const f = await fixture();
  let finish!: (value: unknown) => void;
  f.handlers.set('Sleep', () => new Promise(resolve => finish = resolve));
  const pending = f.run('Sleep');
  f.handlers.set('Sleep', () => response({ sciif: 6 }));
  await f.run('Sleep', 'settings');
  finish(response({ sciif: 3 })); await pending;
  assert.equal(f.ctx.spGetAutomaticJournalRanks(f.storage, 'Sleep').sciif, '6');
  assert.equal(f.ctx.spGetJournalHistory(f.storage, 'Sleep').length, 1);
});

test('changing EasyScholar credentials isolates cached fields, conflicts and partial replies without losing history or manual settings', async () => {
  const oldKey = 'alpha-key-private', newKey = 'beta-key-private';
  const f = await fixture({ 'easyscholar.secretKey': oldKey, 'publicationTagsColumn.aliases': JSON.stringify({ A: ['B'] }) });
  f.setQuery('A', '', { sciif: '9' });
  f.handlers.set('A', () => ({ data: {
    officialRank: { all: { sciif: 2 } },
    customRank: { rank: ['x&&&1'], rankInfo: [{ uuid: 'x', abbName: 'customList', oneRankText: 'Account A' }] }
  } }));
  f.handlers.set('B', () => response({ sciif: 3, sci: 'Q1' }));
  await f.run('A');
  const ranks = () => f.ctx.spGetAutomaticJournalRanks(f.storage, 'A');
  const lookup = () => f.ctx.spGetJournalLookup(f.storage, 'A');
  const previous = lookup();
  assert.equal(previous.conflicts.length, 1);
  assert.equal(ranks().customList, 'Account A[rank=1]');
  f.values['easyscholar.secretKey'] = '  ' + oldKey + ' ';
  for (let i = 0; i < 20; i++) f.ctx.spGetJournalQuery('Journal ' + i);
  assert.equal(lookup(), previous);
  assert.equal(f.ctx.hashCount(), 1);
  f.values['easyscholar.secretKey'] = newKey;
  assert.equal(lookup(), undefined); assert.equal(ranks(), undefined);
  assert.equal(f.ctx.spGetJournalHistory(f.storage, 'A').length, 2);
  f.values['easyscholar.secretKey'] = oldKey;
  assert.equal(lookup(), previous);
  f.values['easyscholar.secretKey'] = newKey;
  f.handlers.set('A', () => response({ sciif: 8 })); f.handlers.set('B', refused(503));
  await f.run('A', 'settings');
  assert.deepEqual(plain(ranks()), { sciif: '8' });
  assert.deepEqual(plain(lookup().failedNames), ['B']);
  assert.equal(f.ctx.spGetJournalHistory(f.storage, 'A').length, 3);
  assert.equal(manual.spManualRankRecord(f.values['publicationTagsColumn.manualRanks'], ['A'], normalize)?.fields.sciif, '9');
  const serialized = JSON.stringify([previous, f.cache.get('A'), f.notices, f.ctx.spJournalPreferences().raw]);
  assert.ok(!serialized.includes(oldKey) && !serialized.includes(newKey));

  const reopened = await fixture(f.values);
  reopened.cache.set('A', plain(f.cache.get('A')));
  assert.equal(reopened.ctx.spGetAutomaticJournalRanks(reopened.storage, 'A').sciif, '8');
  for (const key of [oldKey, '']) {
    reopened.values['easyscholar.secretKey'] = key;
    assert.equal(reopened.ctx.spGetAutomaticJournalRanks(reopened.storage, 'A'), undefined);
  }
});

test('authenticated lookups leave legacy unscoped ratings out of partial refreshes', async () => {
  for (const report of [false, true]) {
    const f = await fixture({ 'publicationTagsColumn.aliases': JSON.stringify({ A: ['B'] }) });
    const old = journals.spJournalQuery('A', { A: ['B'] }, '{}');
    f.cache.set('A', { rank: { pku: 'Old', privateList: 'Legacy[rank=1]' },
      ...(report ? { rankLookup: { ...old, conflicts: [], failedNames: [] } } : {}) });
    assert.equal(f.ctx.spGetJournalLookup(f.storage, 'A'), undefined);
    assert.equal(f.ctx.spGetAutomaticJournalRanks(f.storage, 'A'), undefined);
    f.handlers.set('A', () => response({ sciif: 8 })); f.handlers.set('B', refused(503));
    await f.run('A');
    assert.deepEqual(plain(f.cache.get('A')!.rank), { sciif: '8' });
  }
});

test('per-journal retry delays and provider pauses belong to the active account for both services', async () => {
  for (const provider of ['easyscholar', 'garden']) for (const status of [401, 503]) {
    const key = provider === 'garden' ? 'garden.apiKey' : 'easyscholar.secretKey';
    const f = await fixture({ 'publicationTagsColumn.source': provider, [key]: 'first-key-private' });
    f.handlers.set('Sleep', refused(status));
    await f.run('Sleep'); await f.run('Sleep');
    assert.deepEqual(f.calls, ['Sleep']);
    const policy = f.ctx.publicationTagUpdateBackoff;
    assert.doesNotMatch(JSON.stringify([...policy.retryAt.keys(), ...policy.pausedUntil.keys()]), /first-key-private/);
    f.values[key] = 'second-key-private';
    f.handlers.set('Sleep', () => provider === 'garden' ? { status: 200, response: {
      results: [{ matched: true, labels: [{ name: 'IF', value: 8 }] }]
    } } : response({ sciif: 8 }));
    assert.equal(await f.run('Sleep'), 1);
    assert.deepEqual(f.calls, ['Sleep', 'Sleep']);
    assert.equal(f.ctx.spGetAutomaticJournalRanks(f.storage, 'Sleep')[provider === 'garden' ? 'IF' : 'sciif'], '8');
    f.values[key] = 'first-key-private';
    assert.equal(f.ctx.spGetAutomaticJournalRanks(f.storage, 'Sleep'), undefined);
    await f.run('Sleep');
    assert.deepEqual(f.calls, ['Sleep', 'Sleep']);
  }
});

test('changing the account during a refresh ignores the old EasyScholar result', async () => {
  const f = await fixture();
  let finish!: (value: unknown) => void;
  f.handlers.set('Sleep', () => new Promise(resolve => finish = resolve));
  const pending = f.run('Sleep', 'settings');
  f.values['easyscholar.secretKey'] = 'NEW';
  f.handlers.set('Sleep', () => response({ sciif: 8 }));
  await f.run('Sleep', 'settings');
  finish(response({ sciif: 3 })); await pending;
  assert.equal(f.ctx.spGetAutomaticJournalRanks(f.storage, 'Sleep').sciif, '8');
});

test('history keeps provider, name and metric years separate without copying stale or manual fields', async () => {
  const f = await fixture({ 'publicationTagsColumn.aliases': JSON.stringify({ A: ['B'] }) });
  f.setQuery('Original', 'A', { sciif: '10' });
  f.handlers.set('A', () => response({ sciif: 4, sci: 'Q1' }));
  f.handlers.set('B', () => response({ sciif: 2, ssci: 'Q3' }));
  const snapshots = (): history.JournalSnapshot[] => f.ctx.spGetJournalHistory(f.storage, 'Original');
  await f.run('Original'); await f.run('Original', 'settings');
  assert.deepEqual(snapshots().map(entry => entry.name).join(','), 'A,B');
  assert.equal(snapshots()[0].metricYear, undefined);
  assert.ok(snapshots()[0].checkedAt);
  assert.equal(snapshots()[0].rank.sciif, '4');
  f.handlers.set('A', () => response({ sciif: 5 }));
  f.handlers.set('B', () => { throw new Error('network'); });
  await f.run('Original', 'settings');
  assert.equal(f.ctx.spGetAutomaticJournalRanks(f.storage, 'Original').ssci, 'Q3');
  assert.deepEqual(plain(snapshots().at(-1)!.rank), { sciif: '5' });
  f.values['publicationTagsColumn.source'] = 'garden';
  f.setQuery('Original', 'New');
  f.handlers.set('New', () => ({ status: 200, response: { results: [{ matched: true,
    labels: [{ name: 'IF', value: 1, metricYear: 2023 }, { name: 'JCR', value: '2', year: '2023' },
      { name: '中科院 2025', value: '1区' }, { name: '5YIF', value: 1.1 }] }] } }));
  await f.run('Original', 'settings');
  assert.equal(snapshots().length, 6);
  const garden = snapshots().filter(row => row.provider === 'garden');
  assert.deepEqual(plain(garden.find(row => row.metricYear === 2023)!.rank), { IF: '1', JCR: 'Q2' });
  assert.deepEqual(plain(garden.find(row => row.metricYear === 2025)!.rank), { '中科院 2025': '1区' });
  assert.deepEqual(plain(garden.find(row => row.metricYear == null)!.rank), { '5YIF': '1.1' });
  assert.equal(f.ctx.spGetAutomaticJournalRanks(f.storage, 'Original').JCR, 'Q2');
});

test('a lookup sharing a queued request that the backoff skipped keeps the answer it already has', async () => {
  const f = await fixture({ 'publicationTagsColumn.aliases': JSON.stringify({ B: ['B2'] }) });
  vm.runInNewContext(await script(new URL('upstream/utils/rateLimitedRequestScheduler.ts', root)), f.ctx);
  f.ctx.publicationRequestScheduler = new f.ctx.RateLimitedRequestScheduler(600, { now: f.now,
    delay: (ms: number) => new Promise(resolve => setTimeout(() => resolve(f.advance(ms)))) });
  f.handlers.set('B', () => response({ sciif: 1 })); f.handlers.set('A', refused(403)); f.handlers.set('B2', () => response({ sciif: 1 }));
  // B's second name joins the request B2 queued for its first name; A's refusal then pauses the provider before it starts.
  await Promise.all([f.run('B'), f.run('A'), f.run('B2')]);
  assert.deepEqual(f.calls, ['B', 'A']);
  assert.deepEqual(plain(f.cache.get('B')!.rank), { sciif: '1' });
  assert.deepEqual(plain(f.cache.get('B')!.rankLookup.failedNames), ['B2']);
  assert.equal(f.cache.get('B2'), undefined);
});

test('a successful lookup or a new API key ends a provider pause', async () => {
  const f = await fixture();
  f.handlers.set('A', refused(403)); f.handlers.set('B', () => response({ sciif: 1 })); f.handlers.set('C', () => response({ sciif: 2 }));
  await f.run('A'); await f.run('B'); assert.deepEqual(f.calls, ['A']);
  await f.run('B', 'column-click'); await f.run('C');
  assert.deepEqual(f.calls, ['A', 'B', 'C']);
  // A refuses again once its retry delay is over, pausing the old key; a new key is not paused.
  f.advance(retryDelay); await f.run('A'); await f.run('C2');
  f.values['easyscholar.secretKey'] = 'NEW'; f.handlers.set('D', () => response({ sciif: 3 }));
  await f.run('D'); assert.deepEqual(f.calls, ['A', 'B', 'C', 'A', 'D']);
});

test('a failed manual lookup does not delay automatic lookups of the journal', async () => {
  const f = await fixture();
  f.handlers.set('A', () => { throw new Error('network'); });
  await f.run('A', 'column-click'); await f.run('A');
  assert.deepEqual(f.calls, ['A', 'A']);
});

async function panel(f: Awaited<ReturnType<typeof fixture>>) {
  const dom = domFixture(); const parent = new dom.Element(), status = new dom.Element();
  const win: any = new dom.Element('window'); win.document = dom.document; dom.document.defaultView = win;
  dom.Element.prototype['scrollIntoView'] = () => {};
  vm.runInNewContext(await script(new URL('app/journalHistory.ts', root)), f.ctx);
  vm.runInNewContext(await script(new URL('upstream/utils/zoteroPane.ts', root)), f.ctx);
  vm.runInNewContext(await script(new URL('app/manualRanks.ts', root)), f.ctx);
  const stop = f.ctx.spRenderManualRanks(dom.document, parent, status);
  const input = label => parent.querySelectorAll('input').find(node => node.getAttribute('aria-label') === label)!;
  const click = async label => {
    const button = parent.querySelectorAll('button').find(node => node.textContent === label);
    assert.ok(button, label);
    for (const listener of button.listeners.get('click') || []) await listener({});
  };
  const text = () => [parent, ...parent.querySelectorAll('p'), ...parent.querySelectorAll('td')].map(node => node.textContent).join('\n');
  return { parent, status, input, click, text, stop };
}

test('journal settings save query-only records, fetch them immediately and show conflict sources and the manual choice', async () => {
  const f = await fixture({ 'publicationTagsColumn.aliases': JSON.stringify({ New: ['Alias'] }) });
  f.handlers.set('New', () => response({ sciif: '3', ssci: 'Q1' }));
  f.handlers.set('Alias', () => response({ sciif: '2', pku: '北核' }));
  const ui = await panel(f); f.ctx.addon.api.openManualJournal('Old');
  ui.input('Query journal name').value = 'New';
  await ui.click('Save journal settings');
  assert.deepEqual(f.calls, ['New', 'Alias']);
  assert.equal(manual.spManualRankRecord(f.values['publicationTagsColumn.manualRanks'], ['Old'], normalize)!.queryTitle, 'New');
  assert.match(ui.text(), /New: 3\nAlias: 2/);
  f.setQuery('Old', 'New', { sciif: '9' }); f.ctx.addon.api.openManualJournal('Old');
  assert.equal(ui.input('Query journal name').value, 'New');
  assert.match(ui.text(), /9 \(Manual\)/);
  ui.input('Query journal name').value = 'Unsaved';
  await ui.click('Refresh journal ratings');
  assert.match(ui.status.textContent, /Save the query name/); assert.equal(f.calls.length, 2);
  ui.stop(); assert.equal(f.ctx.addon.api.openManualJournal, undefined);
});

test('the settings open the chosen journal once', async () => {
  const f = await fixture();
  f.ctx.Zotero.Utilities = { Internal: { openPreferences() {} } };
  const open = await panel(f);
  f.ctx.spOpenSettings('Sleep');
  assert.equal(open.input('Journal name').value, 'Sleep');
  open.stop();
  const reopened = await panel(f);
  assert.equal(reopened.input('Journal name').value, '');
  reopened.stop();
  f.ctx.spOpenSettings('Nature');
  const opened = await panel(f);
  assert.equal(opened.input('Journal name').value, 'Nature');
  opened.stop();
  const later = await panel(f);
  assert.equal(later.input('Journal name').value, '');
});

test('history changes require the journal name to match the loaded journal', async () => {
  const f = await fixture();
  f.handlers.set('Sleep', () => response({ sciif: 4 }));
  await f.run('Sleep');
  const ui = await panel(f); f.ctx.addon.api.openManualJournal('Sleep');
  ui.input('Metric year').value = '2023'; ui.input('IF').value = '2';
  await ui.click('Add past ratings');
  const original = plain(f.cache.get('Sleep'));
  const title = ui.input('Journal name');
  title.ownerDocument.defaultView.confirm = () => assert.fail('Stale history should not offer to delete a row');
  title.value = 'Other';
  ui.input('Metric year').value = '2022'; ui.input('IF').value = '1';
  await ui.click('Add past ratings');
  assert.match(ui.text(), /Load the journal name before saving/);
  title.value = 'Sleep'; await ui.click('Edit'); ui.input('IF').value = '3';
  title.value = 'Other'; await ui.click('Save changes');
  ui.input('Set metric year').value = '2025'; await ui.click('Save');
  await ui.click('Delete');
  title.value = ''; await ui.click('Load'); await ui.click('Save changes');
  assert.deepEqual(plain(f.cache.get('Sleep')), original);
  assert.equal(f.cache.size, 1);
  title.value = 'Other'; await ui.click('Load');
  assert.equal(ui.input('Metric year').value, '');
  ui.input('Metric year').value = '2024'; ui.input('IF').value = '5';
  await ui.click('Add past ratings');
  assert.equal(f.ctx.spGetJournalHistory(f.storage, 'Other')[0].rank.IF, '5');
  ui.stop();
});

test('refreshing ratings and saving settings preserve unsaved history fields for the same journal', async () => {
  const f = await fixture();
  const ui = await panel(f); f.ctx.addon.api.openManualJournal('Sleep');
  ui.input('Metric year').value = '2023'; ui.input('IF').value = '2';
  f.handlers.set('Sleep', () => { throw new Error('network'); });
  await ui.click('Refresh journal ratings');
  assert.match(ui.status.textContent, /Journal lookup failed/);
  assert.equal(ui.input('Metric year').value, '2023');
  f.handlers.set('Sleep', () => response({ sciif: 4 }));
  await ui.click('Refresh journal ratings');
  assert.equal(ui.input('IF').value, '2');
  await ui.click('Add past ratings');
  await ui.click('Edit'); ui.input('IF').value = '3';
  ui.input('Set metric year').value = '2024';
  await ui.click('Save journal settings');
  assert.equal(ui.input('Set metric year').value, '2024');
  ui.input('Query journal name').value = 'Other';
  f.handlers.set('Other', () => response({ sciif: 5 }));
  await ui.click('Save journal settings');
  assert.match(ui.text(), /Queried: Other/);
  assert.equal(ui.input('IF').value, '3');
  await ui.click('Save changes');
  const entries: history.JournalSnapshot[] = f.ctx.spGetJournalHistory(f.storage, 'Sleep');
  assert.equal(entries.length, 3);
  assert.equal(entries.find(row => row.provider === 'manual')!.rank.IF, '3');
  ui.stop();
});

test('failed journal writes preserve the previous report and an unsaved history form', async () => {
  const f = await fixture();
  f.handlers.set('Sleep', () => response({ sciif: 4 }));
  await f.run('Sleep');
  const previous = plain(f.cache.get('Sleep'));
  let fail!: (reason: Error) => void;
  const pending = new Promise<void>((_resolve, reject) => fail = reject);
  const batches: string[][] = [];
  f.storage.setAndFlush = async entries => { batches.push(entries.map(entry => entry.key)); await pending; };
  const ui = await panel(f); f.ctx.addon.api.openManualJournal('Sleep');
  ui.input('Metric year').value = '2023'; ui.input('IF').value = '2.5';
  const saving = ui.click('Add past ratings');
  await Promise.resolve();
  assert.doesNotMatch(ui.text(), /Rating history saved/);
  fail(new Error('Disk full')); await saving;
  assert.match(ui.text(), /Disk full/);
  assert.equal(ui.input('IF').value, '2.5');
  f.handlers.set('Sleep', () => response({ sciif: 5 }));
  await ui.click('Refresh journal ratings');
  assert.match(ui.status.textContent, /Disk full/);
  assert.deepEqual(plain(batches), [['rankHistory'], ['rank', 'rankLookup', 'rankHistory']]);
  assert.deepEqual(plain(f.cache.get('Sleep')), previous);
  ui.stop();
});

test('journal history lets users date an observation and edit past years independently of current ratings', async () => {
  const f = await fixture();
  f.handlers.set('Sleep', () => response({ sciif: 4.2, ssci: 'Q1' }));
  await f.run('Sleep');
  const ui = await panel(f); f.ctx.addon.api.openManualJournal('Sleep');
  const snapshots = (): history.JournalSnapshot[] => f.ctx.spGetJournalHistory(f.storage, 'Sleep');
  assert.match(ui.text(), /EasyScholar/);
  assert.equal(ui.input('Set metric year').value, '');
  ui.input('Set metric year').value = '2024'; await ui.click('Save');
  assert.equal(snapshots()[0].assignedYear, 2024);
  assert.equal(snapshots()[0].metricYear, undefined);
  ui.input('Metric year').value = '2023';
  ui.input('IF').value = '0'; ui.input('JCR quartile').value = 'Q5';
  await ui.click('Add past ratings'); assert.equal(snapshots().length, 1);
  ui.input('JCR quartile').value = 'q2'; await ui.click('Add past ratings');
  assert.equal(snapshots().length, 2);
  assert.deepEqual(plain(snapshots()[1]), { provider: 'manual', name: 'Sleep', metricYear: 2023, rank: { IF: '0', JCR: 'Q2' } });
  await ui.click('Edit'); ui.input('IF').value = '3.5'; await ui.click('Save changes');
  assert.equal(snapshots()[1].rank.IF, '3.5');
  f.ctx.addon.api.openManualJournal('Other'); assert.doesNotMatch(ui.text(), /EasyScholar/);
  f.ctx.addon.api.openManualJournal('Sleep'); assert.match(ui.text(), /3\.5/);
  assert.equal(ui.input('Set metric year').value, '2024');
  assert.equal(f.ctx.spGetAutomaticJournalRanks(f.storage, 'Sleep').sciif, '4.2');
  ui.stop();
});

test('a lookup finishing after the settings journal changes leaves the current panel intact', async () => {
  const f = await fixture(); let finish!: (value: unknown) => void;
  f.handlers.set('New', () => new Promise(resolve => finish = resolve));
  const ui = await panel(f); f.ctx.addon.api.openManualJournal('Old');
  ui.input('Query journal name').value = 'New';
  const saving = ui.click('Save journal settings');
  for (let i = 0; i < 8; i++) await Promise.resolve();
  assert.deepEqual(f.calls, ['New']);
  f.ctx.addon.api.openManualJournal('Other');
  finish(response({ sciif: 6 })); await saving;
  assert.equal(ui.input('Journal name').value, 'Other');
  assert.equal(ui.input('Query journal name').value, '');
  assert.doesNotMatch(ui.text(), /Queried: New/);
  assert.equal(f.cache.get('Old')!.rank['sciif'], '6');
  ui.stop();
});
