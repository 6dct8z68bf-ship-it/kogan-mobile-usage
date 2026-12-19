'use strict';

const fs = require('fs');
const path = require('path');

const { maskPhoneNumber } = require('./mask');
const { normaliseDate } = require('./clean-usage');

/**
 * Per-account detail snapshot kept on the published site (pages/data.json).
 *
 * It stores the parsed usage rows for each account, by day, so days that fell
 * out of Kogan's rolling window are not lost. Only report fields are stored;
 * phone numbers in the "number" column are masked before writing, because the
 * file lives on public GitHub Pages.
 */

function emptyStore() {
  return { version: 1, updatedAt: null, accounts: {} };
}

function loadDetailStore(file) {
  if (!file) return emptyStore();
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (data && typeof data === 'object' && data.accounts && typeof data.accounts === 'object') {
      return { version: 1, updatedAt: data.updatedAt || null, accounts: data.accounts };
    }
  } catch {
    /* missing or unreadable: start empty, just like a first run */
  }
  return emptyStore();
}

function saveDetailStore(file, store) {
  if (!file) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(store, null, 2)}\n`, 'utf8');
}

/** Canonical day key (YYYY-MM-DD), so "09/10/2026" and "2026-10-09" match. */
function dayKey(row) {
  return normaliseDate(row && row.date).iso;
}

/**
 * Replace the days present in `newRows` with the freshly fetched rows and keep
 * every older day that this fetch no longer covers.
 */
function mergeRowsByDay(previousRows, newRows) {
  const fresh = Array.isArray(newRows) ? newRows : [];
  const freshDays = new Set(fresh.map(dayKey));
  const kept = (Array.isArray(previousRows) ? previousRows : []).filter(
    (row) => !freshDays.has(dayKey(row))
  );
  return kept.concat(fresh);
}

const ROW_FIELDS = ['date', 'time', 'type', 'country', 'durationMB', 'charged'];

/** Keep only the fields the report needs, with phone numbers masked. */
function sanitiseRows(rows) {
  return (Array.isArray(rows) ? rows : []).map((row) => {
    const out = {};
    for (const field of ROW_FIELDS) {
      const value = row ? row[field] : '';
      out[field] = value === undefined || value === null ? '' : String(value);
    }
    const number = row && row.number !== undefined && row.number !== null ? String(row.number) : '';
    out.number = maskPhoneNumber(number);
    return out;
  });
}

module.exports = {
  emptyStore,
  loadDetailStore,
  saveDetailStore,
  mergeRowsByDay,
  sanitiseRows,
  dayKey,
  ROW_FIELDS,
};
