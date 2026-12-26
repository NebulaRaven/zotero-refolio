// SPDX-License-Identifier: AGPL-3.0-or-later
import type { RankValues } from './models.ts';
import type { JournalSource } from './journals.ts';
import { spJournalQuartile, spValidateManualRank } from './manualRanks.ts';

export interface JournalSnapshot {
  provider: string;
  name: string;
  checkedAt?: string;
  metricYear?: number;
  assignedYear?: number;
  rank: RankValues;
}

function metricYear(value: unknown): number | undefined {
  if (typeof value !== 'number' && typeof value !== 'string') return undefined;
  return /^[1-9]\d{3}$/.test(String(value).trim()) ? Number(value) : undefined;
}

export function spHistoryYear(value: string): number {
  const year = metricYear(value);
  if (!year) throw new Error('ui-error-journal-metric-year');
  return year;
}

// Keep the names and years returned by each source separate, before alias merging,
// partial-failure fallback or manual display overrides can mix observations.
export function spJournalSnapshots(provider: string, sources: JournalSource[], checkedAt: string): JournalSnapshot[] {
  const rows: JournalSnapshot[] = [];
  for (const { name, response } of sources) {
    const result = response?.data?.officialRank;
    if (!result?.all) continue;
    const byYear = new Map<number | undefined, RankValues>();
    for (const [key, raw] of Object.entries(result.all).sort(([a], [b]) => a.localeCompare(b))) {
      if (raw == null || !String(raw).trim()) continue;
      if (!/^(?:sciif5?|IF|5YIF|JCR|sci|ssci|sciBase|sciUp|中科院(?:\s*\d{4})?|新锐|综合影响因子|复合影响因子)$/.test(key)) continue;
      const year = metricYear(result.metricYears?.[key]) ?? metricYear(/^中科院\s*(\d{4})$/.exec(key)?.[1])
        ?? metricYear(result.metricYear);
      const values = byYear.get(year) ?? {};
      const text = String(raw).trim();
      values[key] = key === 'JCR' ? spJournalQuartile(text) ?? text : text;
      byYear.set(year, values);
    }
    for (const [year, rank] of byYear) rows.push({ provider, name, checkedAt, metricYear: year, rank });
  }
  return rows;
}

export function spAppendJournalSnapshots(previous: JournalSnapshot[], snapshots: JournalSnapshot[]): JournalSnapshot[] {
  const entries = [...previous];
  for (const row of snapshots) {
    const last = entries.findLast(entry => entry.provider === row.provider && entry.name === row.name &&
      entry.metricYear === row.metricYear);
    if (last?.checkedAt?.slice(0, 10) === row.checkedAt?.slice(0, 10) &&
        JSON.stringify(last?.rank) === JSON.stringify(row.rank)) continue;
    entries.push(row);
  }
  return entries.length === previous.length ? previous : entries;
}

export function spManualSnapshot(name: string, year: string, impact: string, quartile: string, zone: string): JournalSnapshot {
  const metricYear = spHistoryYear(year);
  const rank: RankValues = {};
  if (impact.trim()) rank.IF = spValidateManualRank('IF', impact);
  if (quartile.trim()) {
    const value = spJournalQuartile(quartile);
    if (!value) throw new Error('ui-error-journal-quartile');
    rank.JCR = value;
  }
  if (zone.trim()) rank.cas = zone.trim();
  if (!Object.keys(rank).length) throw new Error('ui-error-rank-value');
  return { provider: 'manual', name, metricYear, rank };
}
