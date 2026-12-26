import { getString } from "../upstream/utils/locale.ts";
// SPDX-License-Identifier: AGPL-3.0-or-later
import type { JournalLookup, JournalQuery, JournalRankMerge, ManualRankRecord, ManualRanks, RankValues } from '../core/models.ts';
import { spJournalQuery, spJournalConflictSignature, spPublicationNames, spNormalizeJournalName, type JournalSource } from '../core/journals.ts';
import { spAppendJournalSnapshots, spJournalSnapshots, type JournalSnapshot } from '../core/journalHistory.ts';
import { spManualRankRecord, spReadManualRanks } from '../core/manualRanks.ts';
import { getPref } from '../upstream/utils/prefs.ts';


export interface JournalStorage {
  readonly disposed?: boolean;
  readonly loadError?: Error;
  readonly lock?: { promise: PromiseLike<unknown> };
  get(item: { key: string }, field: string): unknown;
  setAndFlush(entries: Array<{ item: { key: string }; key: string; value: unknown }>): Promise<void>;
}

export interface JournalPreferences {
  readonly raw: readonly unknown[];
  readonly source: string;
  readonly account?: string;
  readonly manualEnabled: boolean;
  aliases(): unknown;
  manualRanks(): ManualRanks;
  readonly queries: Map<string, JournalQuery>;
  readonly records: Map<string, ManualRankRecord | undefined>;
}

export const journalCacheLimit = 5000;
let journalPreferences: JournalPreferences | undefined;
let activeAccount: { provider: string; key: string; id: string } | undefined;

// Column reads are synchronous. Derive the cache namespace once per active credential
// and expose only that namespace to persisted lookups, the scheduler and retry timers.
function journalAccount(provider: string): string | undefined {
  const key = String(getPref(provider === 'garden' ? 'garden.apiKey' : 'easyscholar.secretKey') || '').trim();
  if (!key) { activeAccount = undefined; return; }
  if (activeAccount?.provider === provider && activeAccount.key === key) return activeAccount.id;
  const hash = Components.classes['@mozilla.org/security/hash;1'].createInstance(Components.interfaces.nsICryptoHash);
  const bytes = new TextEncoder().encode(JSON.stringify(['refolio:journal', provider, key]));
  hash.initWithString('sha256');
  hash.update(bytes, bytes.length);
  const id = `${provider}:sha256:${hash.finish(true)}`;
  activeAccount = { provider, key, id };
  return id;
}

// The item-tree columns look up each row's journal several times per render and sort. Parsing
// the preferences and normalizing every alias and manual name on each lookup made sorting a
// large library take seconds, so the parsed preferences and per-title results are kept until
// one of the raw preference values changes. Thrown errors are not kept: invalid JSON keeps reporting.
export function spJournalPreferences(): JournalPreferences {
  const source = getPref('publicationTagsColumn.source') || 'easyscholar';
  const account = journalAccount(source);
  const raw = [getPref('publicationTagsColumn.aliases'), getPref('publicationTagsColumn.manualRanks'),
    source, getPref('function.manualJournalRanks.enable'), account] as const;
  if (journalPreferences?.raw.every((value, index) => value === raw[index])) return journalPreferences;
  const [aliases, manualRanks, , manualEnabled] = raw;
  let parsedAliases: unknown, parsedManualRanks: ManualRanks | undefined;
  return journalPreferences = { raw, source, account, manualEnabled,
    aliases: () => parsedAliases ??= JSON.parse(aliases || '{}'),
    manualRanks: () => parsedManualRanks ??= spReadManualRanks(manualRanks),
    queries: new Map(), records: new Map() };
}

export function spRememberJournal<T>(results: Map<string, T>, title: string, compute: () => T): T {
  if (results.has(title)) return results.get(title) as T;
  const value = compute();
  if (results.size >= journalCacheLimit) results.delete(results.keys().next().value);
  results.set(title, value);
  return value;
}

export function spGetJournalQuery(title: string, prefs = spJournalPreferences()): JournalQuery {
  return spRememberJournal(prefs.queries, title, () =>
    spJournalQuery(title, prefs.aliases(), prefs.manualRanks(), prefs.source, prefs.account));
}

export function spGetJournalLookup(storage: JournalStorage, title: string): JournalLookup | undefined {
  const report = storage.get({ key: title }, 'rankLookup') as JournalLookup | undefined;
  return report?.identity === spGetJournalQuery(title).identity ? report : undefined;
}

export function spGetAutomaticJournalRanks(storage: JournalStorage, title: string): RankValues | undefined {
  const prefs = spJournalPreferences();
  const query = spGetJournalQuery(title, prefs);
  const report = storage.get({ key: title }, 'rankLookup') as JournalLookup | undefined;
  // A legacy rank without a lookup cannot be attributed to any configured account.
  if (report ? report.identity !== query.identity : query.redirected || prefs.account) return undefined;
  const rank = storage.get({ key: title }, 'rank');
  return rank === '' ? {} : rank as RankValues | undefined;
}

export function spJournalChosenValue(title: string, field: string, automatic: string): string {
  if (getPref('function.manualJournalRanks.enable') !== false) {
    const names = spPublicationNames(title, getPref('publicationTagsColumn.aliases') || '{}');
    const value = spManualRankRecord(getPref('publicationTagsColumn.manualRanks'), names, spNormalizeJournalName)?.fields[field];
    if (value === null) return getString("ui-hidden-manually");
    if (value !== undefined) return `${value} (${getString("ui-manual-2")})`;
  }
  return automatic;
}

export function spGetJournalHistory(storage: JournalStorage, title: string): JournalSnapshot[] {
  return (storage.get({ key: title }, 'rankHistory') as JournalSnapshot[] | undefined) ?? [];
}

const journalWrites = new WeakMap<JournalStorage, Promise<unknown>>();
const closingJournals = new WeakSet<JournalStorage>();

export function spJournalStorageOpen(storage: JournalStorage): boolean {
  return !storage.disposed && !closingJournals.has(storage);
}

// Serialize the read/modify/write step as well as the disk write. A provider reply may
// append a snapshot while the settings panel is editing another row.
async function writeJournal<T>(storage: JournalStorage, action: () => Promise<T>): Promise<T> {
  if (!spJournalStorageOpen(storage)) throw new Error('ui-enable-the-item-table-and-restart-zotero-to-query');
  const write = async () => {
    await storage.lock?.promise;
    if (storage.loadError) throw storage.loadError;
    return action();
  };
  const pending = journalWrites.get(storage);
  const operation = pending ? pending.then(write, write) : write();
  journalWrites.set(storage, operation);
  try { return await operation; }
  finally { if (journalWrites.get(storage) === operation) journalWrites.delete(storage); }
}

export async function spCloseJournalStorage(storage: JournalStorage & { dispose(): Promise<void> }) {
  closingJournals.add(storage);
  try { await journalWrites.get(storage); }
  finally { await storage.dispose(); }
}

export function spUpdateJournalHistory(storage: JournalStorage, title: string,
  update: (rows: JournalSnapshot[]) => JournalSnapshot[]): Promise<void> {
  return writeJournal(storage, async () => {
    const previous = spGetJournalHistory(storage, title);
    const next = update(previous);
    if (next !== previous) await storage.setAndFlush([{ item: { key: title }, key: 'rankHistory', value: next }]);
  });
}

const notices = new WeakMap<JournalStorage, Map<string, string>>();

export async function spStoreJournalLookup(storage: JournalStorage, title: string, query: JournalQuery,
  result: JournalRankMerge, failedNames: string[], trigger: string, sources: JournalSource[],
  isCurrent: () => boolean): Promise<boolean> {
  if (!isCurrent()) return false;
  const previous = spGetJournalLookup(storage, title);
  const report: JournalLookup = { ...query, conflicts: result.conflicts, failedNames, checkedAt: new Date().toISOString() };
  const snapshots = spJournalSnapshots(query.provider, sources, report.checkedAt);
  const saved = await writeJournal(storage, async () => {
    if (!isCurrent()) return false;
    const item = { key: title };
    const entries: Array<{ item: typeof item; key: string; value: unknown }> = [
      { item, key: 'rank', value: Object.keys(result.rank).length ? result.rank : '' },
      { item, key: 'rankLookup', value: report }
    ];
    const history = spGetJournalHistory(storage, title);
    const next = spAppendJournalSnapshots(history, snapshots);
    if (next !== history) entries.push({ item, key: 'rankHistory', value: next });
    await storage.setAndFlush(entries);
    return true;
  });
  if (!saved || !spJournalStorageOpen(storage)) return false;
  let seen = notices.get(storage);
  if (!seen) notices.set(storage, seen = new Map());
  if (!report.conflicts.length) { seen.delete(title); return true; }
  const signature = query.identity + spJournalConflictSignature(report.conflicts);
  const unchanged = previous && spJournalConflictSignature(previous.conflicts) === spJournalConflictSignature(report.conflicts);
  if (trigger === 'automatic' && (unchanged || seen.get(title) === signature)) return true;
  if (seen.size >= 200) seen.delete(seen.keys().next().value);
  seen.set(title, signature);
  const popup = new ztoolkit.ProgressWindow(getString("ui-journal-rating-conflicts"), { closeTime: 12000 }).show();
  popup.createLine({ text: title, type: 'default' });
  for (const conflict of report.conflicts) {
    popup.createLine({ text: `${conflict.field}: ${conflict.values.map(value => `${value.name}${value.kind === 'custom' ? ` (${getString("ui-custom")})` : ''} = ${value.value}`).join(' / ')} → ${getString("ui-using")} ${spJournalChosenValue(title, conflict.field, result.rank[conflict.field])}`, type: 'fail' });
  }
  return true;
}
