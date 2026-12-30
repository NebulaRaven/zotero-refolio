import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { script } from './source.mts';
import { testGetString } from './localization.ts';
import { spMergeRanks, spValidJournalResponse } from '../src/core/journals.ts';

async function ranks() {
  const ctx: vm.Context = {};
  vm.runInNewContext(await script(new URL('../src/upstream/utils/easyscholar.ts', import.meta.url)), ctx);
  return ctx.easyscholar_default;
}
const info = (rank, key, value) => ({ rank, key, value });

test('impact factors rank by thresholds and keep the provider value', async () => {
  const r = await ranks();
  assert.deepEqual({ ...r.sciif('12.5') }, info(1, 'SCIIF', '12.5'));
  assert.deepEqual({ ...r.sciif('4') }, info(2, 'SCIIF', '4'));
  assert.deepEqual({ ...r.sciif('0.3') }, info(5, 'SCIIF', '0.3'));
  assert.deepEqual({ ...r.sciif('') }, info(5, 'SCIIF', ''));
  assert.deepEqual({ ...r.sciif('n/a') }, info(undefined, 'SCIIF', 'n/a'));
  assert.deepEqual({ ...r.sciif5('3.9 (2023)') }, info(3, 'SCIIF(5)', '3.9 (2023)'));
  assert.deepEqual({ ...r.sciif5('') }, info(undefined, 'SCIIF(5)', ''));
  assert.deepEqual({ ...r.jci('0.5') }, info(3, 'JCI', '0.5'));
  assert.deepEqual({ ...r.jci('-1') }, info(undefined, 'JCI', '-1'));
});

test('labelled ranks match exact labels, suffixes, prefixes and aliases', async () => {
  const r = await ranks();
  assert.deepEqual({ ...r.sci('Q2') }, info(2, 'SCI', 'Q2'));
  assert.deepEqual({ ...r.ssci('SSCI') }, info(5, 'SSCI', 'SSCI'));
  assert.deepEqual({ ...r.sciBase('医学1区') }, info(1, 'SCI基础版', '医学1区'));
  assert.deepEqual({ ...r.sciUp('工程技术3区') }, info(3, 'SCI升级版', '工程技术3区'));
  assert.deepEqual({ ...r.cug('地学T4') }, info(4, 'CUG', '地学T4'));
  assert.deepEqual({ ...r.cju('T2类') }, info(2, 'YangtzeU', 'T2类'));
  assert.deepEqual({ ...r.scu('A-') }, info(2, 'SCU', 'A-'));
  assert.deepEqual({ ...r.scu('E') }, info(5, 'SCU', 'E'));
  assert.deepEqual({ ...r.hhu('A+类') }, info(1, 'HHU', 'A+类'));
  assert.deepEqual({ ...r.hhu('A类') }, info(2, 'HHU', 'A类'));
  assert.deepEqual({ ...r.ccf('T3') }, info(3, 'CCF', 'T3'));
  assert.deepEqual({ ...r.cqu('权威期刊') }, info(2, 'CQU', '权威期刊'));
  assert.deepEqual({ ...r.ajg('4*') }, info(1, 'AJG', '4*'));
  assert.deepEqual({ ...r.swjtu('C') }, info(5, 'SWJTU', 'C'));
  assert.deepEqual({ ...r.zju('国内一级学术期刊') }, info(1, 'ZJU', '国内一级'));
  assert.deepEqual({ ...r.cssci('CSSCI扩展版') }, info(2, 'CSSCI扩展版', ''));
  assert.deepEqual({ ...r.nju('学科群一流期刊') }, info(1, 'NJU', '学科群一流期刊'));
  assert.deepEqual({ ...r.CPU('学科重要') }, info(5, 'CPU', '学科重要'));
  assert.deepEqual({ ...r.ruc('Z') }, info(undefined, 'RUC', 'Z'));
});

test('indexes without levels show a fixed label', async () => {
  const r = await ranks();
  assert.deepEqual({ ...r.pku('北大核心') }, info(1, '北大中文核心', ''));
  assert.deepEqual({ ...r.eii('EI') }, info(2, 'EI检索', ''));
  assert.deepEqual({ ...r.ahci('AHCI') }, info(2, 'A&HCI 检索', ''));
  assert.deepEqual({ ...r.sciwarn('预警') }, info(1, 'SCIWARN', '预警'));
});

test('single-label lists show their label and ignore anything else', async () => {
  const r = await ranks();
  assert.deepEqual({ ...r.utd24('UTD24') }, info(1, 'UTD24', ''));
  assert.deepEqual({ ...r.ft50('FT50') }, info(1, 'FT50', ''));
  assert.deepEqual({ ...r.xmu('XMU一类') }, info(2, 'XMU一类', ''));
  assert.deepEqual({ ...r.zhongguokejihexin('中国科技核心期刊') }, info(1, '中国科技核心期刊', ''));
  assert.deepEqual({ ...r.utd24('other') }, info(undefined, undefined, undefined));
});

test('custom ranks read letters, explicit rank markers and digits', async () => {
  const r = await ranks();
  assert.deepEqual({ ...r.custom('school', 'B类') }, info(2, 'school', 'B'));
  assert.deepEqual({ ...r.custom('school', 'Top[rank=3]') }, info(3, 'school', 'Top'));
  assert.deepEqual({ ...r.custom('school', '第4档') }, info(4, 'school', '第4档'));
  assert.deepEqual({ ...r.custom('school', 'Core') }, info(1, 'school', 'Core'));
});

async function lookups(names: Record<string, string[]>, answer: (name: string) => unknown, previous?: Record<string, string>) {
  const asked: string[] = [], notices: string[] = [];
  const stored: Array<{ title: string; rank: Record<string, string>; failedNames: string[] }> = [];
  const ctx: vm.Context = { spMergeRanks, spValidJournalResponse, AbortSignal, getString: testGetString, getErrorMessage: String,
    getPref: key => key === 'easyscholar.secretKey' ? 'KEY' : undefined,
    window: { alert: assert.fail, fetch: async url => {
      const name = new URL(url).searchParams.get('publicationName')!; asked.push(name);
      return { status: 200, json: async () => answer(name) };
    } },
    Zotero: { Promise: { delay: () => new Promise(resolve => setImmediate(resolve)) } },
    ztoolkit: { ProgressWindow: class { createLine({ text }) { notices.push(text); return this; } show() { return this; } } },
    spGetJournalQuery: title => ({ provider: 'easyscholar', identity: title, names: names[title] }),
    spJournalPreferences: () => ({ account: 'account' }), spJournalStorageOpen: () => true,
    spGetAutomaticJournalRanks: () => previous,
    spStoreJournalLookup: async (_storage, title, _query, result, failedNames) => {
      stored.push({ title, rank: { ...result.rank }, failedNames: [...failedNames] }); return true;
    } };
  for (const file of ['rateLimitedRequestScheduler', 'publicationTagUpdatePolicy', 'base']) {
    vm.runInNewContext(await script(new URL(`../src/upstream/utils/${file}.ts`, import.meta.url)), ctx);
  }
  const run = (title: string, trigger = 'automatic') => ctx.updatePublicationTags({ get: () => undefined }, title, trigger);
  return { asked, notices, stored, run, paused: () => !ctx.publicationTagUpdateBackoff.allows({ identity: 'any' }, 'account') };
}
const answered = (all: Record<string, unknown>) => ({ code: 200, msg: 'SUCCESS', data: { officialRank: { all } } });

test('a key that EasyScholar rejects pauses the account and is named in the notice', async () => {
  for (const code of [40002, 40005]) {
    const f = await lookups({ A: ['A', 'A2'], B: ['B'] }, () => ({ code, msg: 'Key错误', data: null }));
    await f.run('A'); await f.run('B');
    assert.deepEqual(f.asked, ['A']); assert.equal(f.paused(), true);
    await f.run('B', 'context-menu');
    assert.deepEqual(f.notices, ['EasyScholar rejected the API key. Check it in Refolio settings.']);
    assert.deepEqual(f.stored, []);
  }
});

test('other EasyScholar errors show the message of the service and do not pause the account', async () => {
  const f = await lookups({ A: ['A'], B: ['B'] }, () => ({ code: 50000, msg: '系统维护', data: null }));
  await f.run('A', 'context-menu'); await f.run('B');
  assert.deepEqual(f.notices, ['EasyScholar returned an error: 系统维护']);
  assert.deepEqual(f.asked, ['A', 'B']); assert.equal(f.paused(), false);
});

test('ranks received before the provider pauses are stored with the unasked names and keep the pause', async () => {
  const f = await lookups({ A: ['A', 'A2', 'A3'] }, name => name === 'A' ? answered({ sciif: 2 }) : { code: 40002, msg: 'Key错误' }, { pku: 'Old', sciif: '1' });
  assert.equal(await f.run('A'), 1);
  assert.deepEqual(f.asked, ['A', 'A2']);
  assert.deepEqual(f.stored, [{ title: 'A', rank: { pku: 'Old', sciif: '2' }, failedNames: ['A2', 'A3'] }]);
  assert.equal(f.paused(), true);
});

test('a journal waiting in the queue when another one is refused stores its earlier answer', async () => {
  const f = await lookups({ A: ['A', 'A2'], B: ['B'], C: ['C', 'C2'] },
    name => name === 'B' ? { code: 40002, msg: 'Key错误' } : answered(name === 'A' ? { sciif: 2 } : {}));
  await Promise.all([f.run('A'), f.run('C'), f.run('B')]);
  assert.deepEqual(f.asked, ['A', 'C', 'B']);
  assert.deepEqual(f.stored, [{ title: 'A', rank: { sciif: '2' }, failedNames: ['A2'] }], 'an empty answer with names left to ask is no result');
  assert.equal(f.paused(), true);
});
