// SPDX-License-Identifier: AGPL-3.0-or-later
import { spHistoryYear, spManualSnapshot, type JournalSnapshot } from '../core/journalHistory.ts';
import { getErrorMessage, getString } from '../upstream/utils/locale.ts';
import { spGetJournalHistory, spUpdateJournalHistory, type JournalStorage } from './journalLookup.ts';
import { spElement } from './ui.ts';

export function spRenderJournalHistory(doc: Document, container: HTMLElement, title: string, storage: JournalStorage,
  isCurrent: () => boolean) {
  const create = spElement.bind(null, doc);
  container.replaceChildren();
  const root = create('div', container);
  const status = create('p', root);
  status.setAttribute('role', 'status');
  const rows = create('div', root);
  const form = create('div', root);
  form.className = 'sp-history-fields';
  const input = (parent: Element, key: string) => {
    const field = create('input', parent);
    field.setAttribute('aria-label', getString(key));
    return field;
  };
  const labeled = (key: string) => {
    const label = create('label', form);
    create('span', label, getString(key));
    return input(label, key);
  };
  const year = labeled('ui-journal-metric-year'), impact = labeled('ui-rank-if');
  const quartile = labeled('ui-journal-quartile'), zone = labeled('ui-journal-cas');
  year.inputMode = 'numeric'; impact.inputMode = 'decimal'; quartile.placeholder = 'Q1–Q4';
  const button = (parent: Element, key: string, action: () => void) => {
    const control = create('button', parent, getString(key));
    control.type = 'button';
    control.addEventListener('click', () => {
      if (key !== 'ui-cancel' && !isCurrent()) {
        status.textContent = getString('ui-load-the-journal-name-before-saving');
        return;
      }
      return action();
    });
    return control;
  };
  let editing: JournalSnapshot | undefined;
  const select = (entry?: JournalSnapshot) => {
    editing = entry;
    year.value = String(entry?.metricYear ?? '');
    impact.value = entry?.rank.IF ?? '';
    quartile.value = entry?.rank.JCR ?? '';
    zone.value = entry?.rank.cas ?? '';
    save.textContent = getString(entry ? 'ui-save-changes' : 'ui-journal-history-add');
    cancel.hidden = !entry;
  };
  const update = async (apply: (entries: JournalSnapshot[]) => JournalSnapshot[], clear = false) => {
    const controls = [...root.querySelectorAll('button'), ...root.querySelectorAll('input')];
    for (const control of controls) control.disabled = true;
    status.textContent = '';
    try {
      await spUpdateJournalHistory(storage, title, apply);
      if (!container.contains(root)) return;
      if (clear) select();
      render();
      status.textContent = getString('ui-journal-history-saved');
    } catch (error) { status.textContent = getErrorMessage(error); }
    finally { for (const control of controls) control.disabled = false; }
  };
  const save = button(form, 'ui-journal-history-add', () => {
    const current = editing;
    return update(entries => {
      const entry = spManualSnapshot(title, year.value, impact.value, quartile.value, zone.value);
      if (entries.some(row => row !== current && row.provider === 'manual' && row.metricYear === entry.metricYear)) {
        throw new Error('ui-error-journal-duplicate-year');
      }
      return current ? entries.map(row => row === current ? entry : row) : [...entries, entry];
    }, true);
  });
  const cancel = button(form, 'ui-cancel', () => select());
  select();

  const yearFields = new WeakMap<JournalSnapshot, HTMLInputElement>();
  const render = () => {
    rows.replaceChildren();
    const yearOf = (row: JournalSnapshot) => row.metricYear ?? row.assignedYear ?? 0;
    const entries = [...spGetJournalHistory(storage, title)].sort((a, b) =>
      yearOf(b) - yearOf(a) || (b.checkedAt ?? '').localeCompare(a.checkedAt ?? ''));
    if (!entries.length) return;
    const table = create('table', rows); table.className = 'sp-rank-table';
    const head = create('tr', create('thead', table));
    for (const key of ['ui-journal-metric-year', 'ui-rank-if', 'ui-journal-zones', 'ui-journal-history-source', 'ui-journal-checked']) {
      create('th', head, getString(key));
    }
    const labels = { sci: 'SCI', ssci: 'SSCI', sciBase: getString('ui-rank-cas-basic'), sciUp: getString('ui-rank-cas-upgraded'),
      cas: getString('ui-journal-cas'), sciif5: '5YIF' };
    const body = create('tbody', table);
    for (const entry of entries) {
      const tr = create('tr', body);
      const date = create('td', tr);
      if (entry.metricYear) date.textContent = String(entry.metricYear);
      else {
        const value = input(date, 'ui-journal-assign-year');
        value.inputMode = 'numeric'; value.placeholder = getString('ui-journal-year-unknown');
        value.value = yearFields.get(entry)?.value ?? String(entry.assignedYear ?? '');
        yearFields.set(entry, value);
        button(date, 'ui-save', () => update(current => current.map(row =>
          row === entry ? { ...row, assignedYear: value.value.trim() ? spHistoryYear(value.value) : undefined } : row)));
        if (entry.assignedYear) create('small', date, getString('ui-manual-2'));
      }
      const other = Object.entries(entry.rank).filter(([key]) => key !== 'IF' && key !== 'sciif');
      create('td', tr, entry.rank.IF ?? entry.rank.sciif ?? '—');
      create('td', tr, other.map(([key, value]) => `${labels[key] ?? key} ${value}`).join('\n') || '—');
      const source = create('td', tr);
      if (entry.provider === 'manual') {
        source.textContent = getString('ui-manual-2');
        button(source, 'ui-edit', () => { select(entry); year.focus(); });
        button(source, 'ui-delete', () => {
          if (doc.defaultView?.confirm(getString('ui-journal-history-delete', { args: { year: String(entry.metricYear) } }))) {
            return update(current => current.filter(row => row !== entry), editing === entry);
          }
        });
      } else {
        source.textContent = entry.provider === 'garden' ? 'Garden' : 'EasyScholar';
        create('div', source, entry.name);
      }
      create('td', tr, entry.checkedAt?.slice(0, 10) ?? '—');
    }
  };
  render();
  return { title, storage, refresh: render };
}
