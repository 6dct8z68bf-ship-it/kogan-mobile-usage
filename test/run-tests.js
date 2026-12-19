#!/usr/bin/env node
'use strict';

const assert = require('assert');
const childProcess = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { parseDurationOrSize, toMb } = require('../src/units');
const { parseUsageHtml } = require('../src/parse-usage');
const { cleanUsage, buildProjection } = require('../src/clean-usage');
const { renderReport, fmtMb, groupByMonth } = require('../src/render-report');
const { parseEnvFile, collectAccounts, parsePausedNames } = require('../src/env');
const { isWafBlockPage, extractSupportId } = require('../src/kogan-client');
const { parseDashboardUsage } = require('../src/parse-dashboard');
const { mergeRowsByDay, sanitiseRows } = require('../src/detail-store');
const { maskPhoneNumber } = require('../src/mask');
const archiveIndex = require('../src/archive-index');

const ROOT = path.join(__dirname, '..');
const FIXTURE = path.join(ROOT, 'fixtures', 'usage-history-sample.html');

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    passed += 1;
    process.stdout.write(`  ok    ${name}\n`);
  } catch (err) {
    failed += 1;
    process.stdout.write(`  FAIL  ${name}\n        ${err.message}\n`);
  }
}

function approx(actual, expected, tolerance = 0.005) {
  assert.ok(
    Math.abs(Number(actual) - Number(expected)) <= tolerance,
    `expected ${expected}, got ${actual}`
  );
}

process.stdout.write('\nunits: size and duration parsing\n');

test('parse bytes "965632 B"', () => {
  const r = parseDurationOrSize('965632 B');
  assert.strictEqual(r.kind, 'size');
  assert.strictEqual(r.bytes, 965632);
  approx(r.mb, 965632 / 1048576);
});

test('parse MB "8.32 MB"', () => {
  const r = parseDurationOrSize('8.32 MB');
  assert.strictEqual(r.mb, 8.32);
});

test('byte base is configurable (mbBase)', () => {
  assert.strictEqual(parseDurationOrSize('1048576 B', { mbBase: 1048576 }).mb, 1);
  assert.strictEqual(parseDurationOrSize('1000000 B', { mbBase: 1e6 }).mb, 1);
});

test('parse GB / KB', () => {
  assert.strictEqual(parseDurationOrSize('1.5 GB').mb, 1536);
  assert.strictEqual(parseDurationOrSize('2048 KB').mb, 2);
  assert.strictEqual(parseDurationOrSize('1 GiB').mb, 1024);
});

test('parse call durations 00:03 / 1:50', () => {
  assert.strictEqual(parseDurationOrSize('00:03').seconds, 3);
  assert.strictEqual(parseDurationOrSize('1:50').seconds, 110);
  assert.strictEqual(parseDurationOrSize('01:00:00').seconds, 3600);
});

test('empty and unknown values return null', () => {
  assert.strictEqual(parseDurationOrSize(''), null);
  assert.strictEqual(parseDurationOrSize(null), null);
  assert.strictEqual(parseDurationOrSize('abc'), null);
});

test('toMb conversion', () => {
  approx(toMb(1048576, 1048576), 1);
  approx(toMb(524288, 1048576), 0.5);
});

test('maskPhoneNumber keeps the first and last three digits', () => {
  assert.strictEqual(maskPhoneNumber('0400000123'), '040****123');
  assert.strictEqual(maskPhoneNumber('0400 000 123'), '040****123');
  assert.strictEqual(maskPhoneNumber('61400000012'), '614*****012');
  assert.strictEqual(maskPhoneNumber('Account 1'), 'Account 1');
  assert.strictEqual(maskPhoneNumber(''), '');
  assert.strictEqual(maskPhoneNumber(undefined), '');
});

process.stdout.write('\nenv: .env parsing\n');

test('parse multiple accounts from KOGAN_ACCOUNTS', () => {
  const env = parseEnvFile('KOGAN_ACCOUNTS=0400000000:123456, 0455555555:654321\n# comment\n');
  const accounts = collectAccounts(env);
  assert.strictEqual(accounts.length, 2);
  assert.deepStrictEqual(accounts[0], {
    msisdn: '0400000000',
    pin: '123456',
    name: null,
    source: 'KOGAN_ACCOUNTS',
    paused: false,
  });
  assert.deepStrictEqual(accounts[1], {
    msisdn: '0455555555',
    pin: '654321',
    name: null,
    source: 'KOGAN_ACCOUNTS',
    paused: false,
  });
});

test('parse numbered accounts and drop duplicates', () => {
  const env = parseEnvFile(
    ['KOGAN_MSISDN_1=0400000000', 'KOGAN_PIN_1=111111', 'KOGAN_MSISDN_2=0411111111', 'KOGAN_PIN_2=222222'].join('\n')
  );
  const accounts = collectAccounts(env);
  assert.strictEqual(accounts.length, 2);
  assert.strictEqual(accounts[1].msisdn, '0411111111');

  const dup = collectAccounts(parseEnvFile('KOGAN_ACCOUNTS=0400000000:111111\nKOGAN_MSISDN_1=0400000000\nKOGAN_PIN_1=111111'));
  assert.strictEqual(dup.length, 1);
});

test('attaches owner names from KOGAN_OWNERS', () => {
  const env = parseEnvFile(
    ['KOGAN_ACCOUNTS=0400000000:111111,0455555555:222222', 'KOGAN_OWNERS=0400000000:Alice, 0455555555:Bob'].join('\n')
  );
  const accounts = collectAccounts(env);
  assert.strictEqual(accounts[0].name, 'Alice');
  assert.strictEqual(accounts[1].name, 'Bob');
});

test('supports inline and numbered owner names', () => {
  const inline = collectAccounts(parseEnvFile('KOGAN_ACCOUNTS=0400000009:111111:Carol'));
  assert.strictEqual(inline[0].name, 'Carol');

  const numbered = collectAccounts(
    parseEnvFile(['KOGAN_MSISDN_1=0400000009', 'KOGAN_PIN_1=222222', 'KOGAN_NAME_1=Dave'].join('\n'))
  );
  assert.strictEqual(numbered[0].name, 'Dave');
});

test('accounts without a name stay null and numbers are normalised', () => {
  const accounts = collectAccounts(parseEnvFile('KOGAN_ACCOUNTS=0400 000 099:111111'));
  assert.strictEqual(accounts[0].msisdn, '0400000099');
  assert.strictEqual(accounts[0].name, null);
});

if (!fs.existsSync(FIXTURE)) {
  process.stdout.write(`\n(skipping fixture tests: ${path.relative(ROOT, FIXTURE)} not found)\n`);
  process.stdout.write(`\n${passed} passed, ${failed} failed\n`);
  process.exitCode = failed ? 1 : 0;
  return;
}

const html = fs.readFileSync(FIXTURE, 'utf8');
const parsed = parseUsageHtml(html);

process.stdout.write('\nparse: parsing the sample page\n');

test('parses and reports the account label', () => {
  assert.strictEqual(parsed.ok, true, parsed.message);
  assert.strictEqual(parsed.account, '0400 000 001');
});

test('reads 56 rows and the header', () => {
  assert.strictEqual(parsed.rows.length, 56);
  assert.deepStrictEqual(parsed.columns.slice(0, 7), [
    'Date',
    'Time',
    'Type',
    'Country',
    'Number',
    'Duration/MB',
    'Charged',
  ]);
});

test('reads the footer total Data: 1105.16 MB', () => {
  assert.strictEqual(parsed.footer.dataText, '1105.16 MB');
  assert.strictEqual(parsed.footer.smsCount, 9);
});

process.stdout.write('\nclean: cleanup rules\n');

const analysis = cleanUsage(parsed, { minMb: 1, highlightMb: 50 });

test('ignores 8 records below 1 MB', () => {
  assert.strictEqual(analysis.stats.ignoredCount, 8);
  assert.ok(analysis.ignored.every((r) => r.bytes < 1e6));
  assert.ok(analysis.kept.every((r) => r.bytes >= 1e6));
});

test('highlights 5 records above 50 MB', () => {
  assert.strictEqual(analysis.stats.highlightedCount, 5);
  assert.ok(analysis.highlighted.every((r) => r.bytes > 50e6));
  assert.ok(analysis.kept.filter((r) => !r.highlighted).every((r) => r.bytes <= 50e6));
});

test('keeps 23 records totalling 1103.23 MB', () => {
  assert.strictEqual(analysis.stats.keptCount, 23);
  approx(analysis.stats.totalMb, 1103.23);
  assert.strictEqual(analysis.stats.maxMb, 254.16);
});

test('raw total matches the footer (1024-based byte rows)', () => {
  const diff = Math.abs(analysis.stats.rawTotalMb - 1105.16);
  assert.ok(diff <= 0.02, `difference ${diff.toFixed(4)} MB`);
});

test('daily summary covers 4 days and adds up to the total', () => {
  assert.strictEqual(analysis.days.length, 4);
  const sum = analysis.days.reduce((acc, d) => acc + d.mb, 0);
  approx(sum, analysis.stats.totalMb, 0.01);
});

test('classifies 16 call and 9 SMS records outside the data totals', () => {
  assert.strictEqual(analysis.stats.voiceCount, 16);
  assert.strictEqual(analysis.stats.smsCount, 9);
  assert.strictEqual(analysis.stats.invalidCount, 0);
  assert.strictEqual(analysis.stats.otherCount, 0);
});

test('footer difference stays inside the rounding tolerance', () => {
  const diff = Math.abs(analysis.stats.rawTotalMb - 1105.16);
  assert.ok(diff <= Math.max(0.05, analysis.stats.roundingErrorMb), `difference ${diff}`);
});

test('detail rows are sorted newest first', () => {
  const first = analysis.kept[0];
  const last = analysis.kept[analysis.kept.length - 1];
  assert.strictEqual(first.dateDisplay, '09/10/2026');
  // The 09/10 16:00 row is 965632 B (< 1 MB) and gets ignored, so the newest
  // kept row is 15:00.
  assert.strictEqual(first.timeDisplay, '15:00:00');
  assert.strictEqual(last.dateDisplay, '06/10/2026');
  assert.strictEqual(last.timeDisplay, '09:05:32');
  const keys = analysis.kept.map((r) => r.sortKey);
  const sorted = [...keys].sort().reverse();
  assert.deepStrictEqual(keys, sorted, 'sort keys should be descending');
});

test('boundary values: 1 MB kept, 50 MB not flagged', () => {
  const synthetic = {
    account: 'TEST',
    rows: [
      { date: '01/01/2026', time: '01:00:00', type: 'Domestic Data', country: 'Australia', number: 'Internet', durationMB: '1 MB', charged: 'From Pack' },
      { date: '01/01/2026', time: '02:00:00', type: 'Domestic Data', country: 'Australia', number: 'Internet', durationMB: '50 MB', charged: 'From Pack' },
      { date: '01/01/2026', time: '03:00:00', type: 'Domestic Data', country: 'Australia', number: 'Internet', durationMB: '0.99 MB', charged: 'From Pack' },
    ],
  };
  const result = cleanUsage(synthetic, { minMb: 1, highlightMb: 50 });
  assert.strictEqual(result.stats.keptCount, 2);
  assert.strictEqual(result.stats.ignoredCount, 1);
  assert.strictEqual(result.stats.highlightedCount, 0);
});

const DAY_ROW = (time, durationMB) => ({
  date: '01/01/2026',
  time,
  type: 'Domestic Data',
  country: 'Australia',
  number: 'Internet',
  durationMB,
  charged: 'From Pack',
});

test('the daily flag follows the total alone, the detail table the single record', () => {
  const day = (rows) =>
    cleanUsage({ account: 'TEST', rows }, { minMb: 1, highlightMb: 50, highlightDayMb: 600 }).days[0];

  const singleBig = day([
    DAY_ROW('10:00:00', '120 MB'),
    DAY_ROW('11:00:00', '40 MB'),
    DAY_ROW('12:00:00', '40 MB'),
  ]);
  assert.strictEqual(singleBig.highlighted, 1, 'the record itself is still highlighted');
  assert.strictEqual(singleBig.heavy, false);
  assert.strictEqual(singleBig.mb, 200);

  const busy = day(
    Array.from({ length: 15 }, (_, i) => DAY_ROW(`${String(6 + i).padStart(2, '0')}:00:00`, '46.67 MB'))
  );
  assert.strictEqual(busy.heavy, true);
  assert.strictEqual(busy.highlighted, 0);
  assert.ok(busy.mb > 600, 'heavy without a single standout record');
});

test('exactly 600 MB in a day is not flagged', () => {
  const result = cleanUsage(
    {
      account: 'TEST',
      rows: [DAY_ROW('10:00:00', '100 MB'), DAY_ROW('11:00:00', '250 MB'), DAY_ROW('12:00:00', '250 MB')],
    },
    { minMb: 1, highlightMb: 50, highlightDayMb: 600 }
  );
  assert.strictEqual(result.days[0].mb, 600);
  assert.strictEqual(result.days[0].heavy, false, 'strictly greater only');
  assert.strictEqual(result.stats.heavyDays, 0);
});

test('highlight-day-mb 0 turns the daily flag off, leaving the record rule alone', () => {
  const result = cleanUsage(
    { account: 'TEST', rows: [DAY_ROW('10:00:00', '120 MB')] },
    { minMb: 1, highlightMb: 50, highlightDayMb: 0 }
  );
  assert.strictEqual(result.config.highlightDayMb, 0);
  assert.strictEqual(result.days[0].heavy, false);
  assert.strictEqual(result.days[0].highlighted, 1, 'the record is still highlighted');
  assert.strictEqual(result.stats.heavyDays, 0);
});

test('the report explains the daily flag and keeps the two rules apart', () => {
  const out = renderReport({
    analyses: [cleanUsage(parseUsageHtml(html), { minMb: 1, highlightMb: 50, highlightDayMb: 600 })],
    generatedAt: '2026-10-13 08:00 (Australia/Sydney)',
    settings: { mbBase: 1048576, minMb: 1, highlightMb: 50, highlightDayMb: 600 },
  });
  assert.ok(out.includes('a day totalling more than 600 MB'), 'the chart says what the flag means');
  assert.ok(out.includes('marked separately in the detail table'), 'the two rules are told apart');
  assert.ok(out.includes('600 MB in total'), 'the rules block reports the daily threshold');
});

test('projects the average rate forward to the plan expiry', () => {
  const synthetic = {
    account: 'TEST',
    rows: [
      { date: '01/01/2026', time: '01:00:00', type: 'Domestic Data', country: 'Australia', number: 'Internet', durationMB: '100 MB', charged: 'From Pack' },
      { date: '02/01/2026', time: '01:00:00', type: 'Domestic Data', country: 'Australia', number: 'Internet', durationMB: '300 MB', charged: 'From Pack' },
    ],
  };
  const result = cleanUsage(synthetic, { minMb: 1, highlightMb: 50, projectUntil: '2026-01-11' });
  const p = result.projection;
  assert.ok(p, 'projection expected');
  assert.strictEqual(p.spanDays, 2);
  approx(p.totalMb, 400, 0.001);
  approx(p.avgPerDayMb, 200, 0.001);
  assert.strictEqual(p.remainingDays, 9);
  approx(p.projectedTotalMb, 2200, 0.001);
  assert.strictEqual(p.points.length, 2);
  assert.strictEqual(p.points[0].cumulativeMb.toFixed(0), '100');
  assert.strictEqual(p.points[1].cumulativeMb.toFixed(0), '400');
});

test('projection fills gaps with zero usage days', () => {
  const p = buildProjection(
    [
      { dateIso: '2026-01-01', mb: 100 },
      { dateIso: '2026-01-04', mb: 100 },
    ],
    { projectUntil: '2026-01-04' }
  );
  assert.strictEqual(p.spanDays, 4);
  assert.strictEqual(p.points.length, 4);
  assert.deepStrictEqual(p.points.map((x) => x.cumulativeMb), [100, 100, 100, 200]);
  assert.strictEqual(p.remainingDays, 0);
  approx(p.projectedTotalMb, 200, 0.001);
});

process.stdout.write('\nrender: HTML output\n');

test('renders a standalone HTML report with the key elements', () => {
  const out = renderReport({
    analyses: [analysis],
    generatedAt: '2026-10-10 12:00 (Australia/Sydney)',
    settings: { mbBase: 1048576, minMb: 1, highlightMb: 50 },
    sourceLabel: 'accounts.koganmobile.com.au/service/usage',
  });
  assert.ok(out.startsWith('<!DOCTYPE html>'), 'should start with a DOCTYPE');
  assert.ok(out.includes('<style>'), 'CSS must be inlined');
  assert.ok(!/https?:\/\/[^"']*\.(css|js)/.test(out), 'must not reference external CSS/JS');
  assert.ok(out.includes('0400 000 001'));
  assert.ok(out.includes('高用量') && out.includes('High usage'), 'both languages must be embedded');
  assert.ok(out.includes('254.16 MB'));
  assert.ok(!out.includes('undefined'));
  assert.ok(!out.includes('NaN'));
});

test('the daily chart carries each day of records underneath its bar', () => {
  const out = renderReport({
    analyses: [analysis],
    generatedAt: '2026-10-13 08:00 (Australia/Sydney)',
    settings: { mbBase: 1048576, minMb: 1, highlightMb: 50, highlightDayMb: 600 },
  });

  const starts = [...out.matchAll(/<div class="day" data-date="([^"]+)"/g)];
  assert.strictEqual(starts.length, analysis.days.length, 'one block per day');

  let rows = 0;
  starts.forEach((match, i) => {
    const from = match.index;
    const to = i + 1 < starts.length ? starts[i + 1].index : out.indexOf('<p class="foot-note">', from);
    const block = out.slice(from, to);
    const iso = match[1];
    const dates = [...block.matchAll(/<td class="mono">(\d{2}\/\d{2}\/\d{4})<\/td>/g)].map((m) => m[1]);

    assert.ok(dates.length > 0, `day ${iso} has its records`);
    dates.forEach((display) => {
      const [d, m, y] = display.split('/');
      assert.strictEqual(`${y}-${m}-${d}`, iso, 'a day only lists its own records');
    });
    rows += dates.length;

    assert.ok(block.includes('data-filter="all"'), 'the day keeps the all-records filter');
    assert.ok(block.includes('data-filter="high"'), 'and the > 50 MB filter');
  });

  assert.strictEqual(rows, analysis.kept.length, 'every record is still there, once');
  assert.ok(!out.includes('Usage detail (newest first)'), 'the fixed table is gone');
  assert.ok(!out.includes('用量明細（新 → 舊）'), 'the fixed heading is gone');
  assert.ok(out.includes('Open a month, then click a day'), 'the hint explains the interaction');
  assert.ok(out.includes('class="no-js"'), 'the records remain visible without JavaScript');
  assert.ok(out.includes('.no-js .month-body'), 'the stylesheet opens the month groups without JavaScript');
});

test('adds an overview table for multiple accounts', () => {
  const secondHtml = html.replace('0400 000 001', '0400 000 099');
  const second = cleanUsage(parseUsageHtml(secondHtml), { minMb: 1, highlightMb: 50 });
  second.scope = 'acct-second';
  const first = { ...analysis, scope: 'acct-first' };
  const out = renderReport({
    analyses: [first, second],
    generatedAt: '2026-10-10 12:00 (Australia/Sydney)',
    settings: { mbBase: 1048576, minMb: 1, highlightMb: 50 },
  });
  assert.ok(out.includes('所有門號總覽'), 'overview section expected');
  assert.ok(out.includes('All accounts overview'), 'overview section expected in English too');
  assert.ok(out.includes('0400 000 099'), 'second account expected');
  assert.ok(out.includes('2 個門號'));
  const dupIds = out.match(/id="acct-first"/g) || [];
  assert.strictEqual(dupIds.length, 1, 'ids must be unique');
});

test('embeds both languages and honours the default language', () => {
  const outZh = renderReport({
    analyses: [analysis],
    generatedAt: '2026-10-10 12:00 (Australia/Sydney)',
    settings: { mbBase: 1048576, minMb: 1, highlightMb: 50 },
    lang: 'zh',
  });
  assert.ok(outZh.includes('data-lang="zh"'), 'zh should be the default');
  assert.ok(outZh.includes('data-lang-btn="en"'), 'language switch expected');
  assert.ok(/data-report-id="202610101200"/.test(outZh), 'report id derived from the timestamp');
  assert.ok(
    outZh.includes("'kogan-usage-report-lang:' + (html.getAttribute('data-report-id')"),
    'language choice is remembered per report'
  );
  assert.ok(outZh.includes('<span class="i18n-zh">數據用量報告</span>'), 'zh heading expected');
  assert.ok(outZh.includes('<span class="i18n-en">Data usage report</span>'), 'en heading expected');

  const outEn = renderReport({
    analyses: [analysis],
    generatedAt: '2026-10-10 12:00 (Australia/Sydney)',
    settings: { mbBase: 1048576, minMb: 1, highlightMb: 50 },
    lang: 'en',
  });
  assert.ok(outEn.includes('data-lang="en"'), 'en should be selectable');
  assert.ok(outEn.includes('<title>Kogan Mobile data usage report'), 'english title expected');
});

test('shows owner names when they are configured', () => {
  const alice = { ...analysis, scope: 'acct-alice', owner: 'Alice' };
  const bob = { ...analysis, scope: 'acct-bob', account: '0411 222 333', owner: 'Bob' };
  const out = renderReport({
    analyses: [alice, bob],
    generatedAt: '2026-10-10 12:00 (Australia/Sydney)',
    settings: { mbBase: 1048576, minMb: 1, highlightMb: 50 },
  });
  assert.ok(out.includes('<span class="acct-num">0400 000 001</span>'), 'number as suffix');
  assert.ok(out.includes('>Alice<'), 'owner in the section heading');
  assert.ok(out.includes('<span class="i18n-zh">姓名</span>'), 'zh owner column');
  assert.ok(out.includes('<span class="i18n-en">Owner</span>'), 'en owner column');

  const withoutOwners = renderReport({
    analyses: [{ ...analysis, scope: 'acct-x' }],
    generatedAt: '2026-10-10 12:00 (Australia/Sydney)',
    settings: { mbBase: 1048576, minMb: 1, highlightMb: 50 },
  });
  assert.ok(!withoutOwners.includes('姓名'), 'no owner column when no names are set');
});

test('redact mode hides phone numbers but keeps the owner names', () => {
  const first = { ...analysis, scope: 'account-1', owner: 'dad' };
  const second = { ...analysis, scope: 'account-2', account: '0499 999 999', owner: 'mum' };
  const out = renderReport({
    analyses: [first, second],
    generatedAt: '2026-10-10 12:00 (Australia/Sydney)',
    settings: { mbBase: 1048576, minMb: 1, highlightMb: 50 },
    redact: true,
  });
  assert.ok(!out.includes('0400 000 001'), 'phone number must be hidden');
  assert.ok(!out.includes('0499 999 999'), 'second phone number must be hidden');
  assert.ok(out.includes('>dad<'), 'owner name kept as a label');
  assert.ok(out.includes('>mum<'), 'second owner name kept');
  assert.ok(out.includes('Account 1') && out.includes('Account 2'), 'position based labels');
});

test('hide-names drops the owner names as well', () => {
  const first = { ...analysis, scope: 'account-1', owner: 'dad' };
  const out = renderReport({
    analyses: [first],
    generatedAt: '2026-10-10 12:00 (Australia/Sydney)',
    settings: { mbBase: 1048576, minMb: 1, highlightMb: 50 },
    redact: true,
    hideNames: true,
  });
  assert.ok(!out.includes('dad'), 'owner name must be hidden');
  assert.ok(out.includes('Account 1'), 'position label still used');
  assert.ok(!out.includes('姓名') && !out.includes('>Owner<'), 'no owner column');
});

test('mask-numbers shows a partially masked phone number', () => {
  const first = { ...analysis, scope: 'account-1', account: '0400 000 123', owner: 'dad' };
  const out = renderReport({
    analyses: [first],
    generatedAt: '2026-10-10 12:00 (Australia/Sydney)',
    settings: { mbBase: 1048576, minMb: 1, highlightMb: 50 },
    maskNumbers: true,
  });
  assert.ok(out.includes('040****123'), 'masked number used as the label');
  assert.ok(!out.includes('0400 000 123'), 'the full number must not appear');
  assert.ok(!out.includes('0400000123'), 'the unspaced number must not appear');
  assert.ok(out.includes('>dad<'), 'owner name is kept');
});

test('renders the cumulative usage chart with the projection', () => {
  const withProjection = cleanUsage(parseUsageHtml(html), { minMb: 1, highlightMb: 50, projectUntil: '2027-10-06' });
  const out = renderReport({
    analyses: [withProjection],
    generatedAt: '2026-10-11 10:00 (Australia/Sydney)',
    settings: { mbBase: 1048576, minMb: 1, highlightMb: 50 },
  });
  assert.ok(out.includes('<svg'), 'inline svg expected');
  assert.ok(out.includes('class="proj-line"'), 'dashed projection line expected');
  assert.ok(out.includes('Cumulative usage and projection'), 'section title expected');
  assert.ok(out.includes('累積用量與投射'), 'zh section title expected');
  assert.ok(out.includes('06/10/2027'), 'projection date in the caption');
  assert.ok(/proj-label[^>]*>[^<]*GB</.test(out), 'projected total label expected');
});

test('adds the projected total to the overview table', () => {
  const first = cleanUsage(parseUsageHtml(html), { minMb: 1, highlightMb: 50, projectUntil: '2027-10-06' });
  const second = { ...first, scope: 'account-2', account: '0499 999 999' };
  const out = renderReport({
    analyses: [first, second],
    generatedAt: '2026-10-11 10:00 (Australia/Sydney)',
    settings: { mbBase: 1048576, minMb: 1, highlightMb: 50 },
  });
  const table = out.match(/<table class="overview-table">[\s\S]*?<\/table>/)[0];
  assert.ok(table.includes('Projected by 06/10/2027'), 'projected column header');
  assert.ok(table.includes('投射至 06/10/2027'), 'zh projected column header');
  assert.ok(table.includes(fmtMb(first.projection.projectedTotalMb)), 'projected total in the table');
  assert.ok(out.includes('carried straight to 06/10/2027'), 'projection explained under the table');
});

process.stdout.write('\nmonth grouping\n');

test('groups the days by month, oldest first, without touching the input', () => {
  const days = [{ dateIso: '2026-10-09' }, { dateIso: '2026-09-30' }, { dateIso: '2026-10-01' }];
  const groups = groupByMonth(days);
  assert.deepStrictEqual(groups.map((g) => g.key), ['2026-09', '2026-10']);
  assert.deepStrictEqual(groups[1].days.map((d) => d.dateIso), ['2026-10-01', '2026-10-09']);
  assert.strictEqual(days[0].dateIso, '2026-10-09', 'the input keeps its order');
});

test('every month starts closed and shows its own total', () => {
  const settings = { mbBase: 1048576, minMb: 1, highlightMb: 50 };
  const sepDay = { ...analysis.days[0], dateIso: '2026-09-30', dateDisplay: '30/09/2026' };
  const twoMonths = { ...analysis, scope: 'account-1', days: [sepDay, ...analysis.days] };
  const out = renderReport({
    analyses: [twoMonths],
    generatedAt: '2026-10-10 12:00 (Australia/Sydney)',
    settings,
  });

  assert.strictEqual((out.match(/class="month"/g) || []).length, 2, 'one block per month');
  assert.ok(out.indexOf('data-month="2026-09"') < out.indexOf('data-month="2026-10"'), 'oldest month first');
  assert.ok(!out.includes('month is-open'), 'no month is open on load');
  assert.strictEqual((out.match(/class="month-head" aria-expanded="false"/g) || []).length, 2);

  const octTotal = analysis.days.reduce((sum, d) => sum + d.mb, 0);
  const october = out.match(/<div class="month" data-month="2026-10">[\s\S]*?<\/button>/)[0];
  assert.ok(october.includes(fmtMb(octTotal)), 'month total in the closed header');
  assert.ok(october.includes(`${analysis.days.length} days`), 'day count in the closed header');
  assert.ok(october.includes('width:100.00%'), 'the busiest month fills the comparison bar');

  const september = out.match(/<div class="month" data-month="2026-09">[\s\S]*?<\/button>/)[0];
  assert.ok(september.includes(fmtMb(sepDay.mb)), 'a partial month reports its own total');
  assert.ok(september.includes('1 day'), 'singular day count');

  assert.strictEqual(
    (out.match(/class="day" data-date=/g) || []).length,
    twoMonths.days.length,
    'every day is still rendered inside its month'
  );
  assert.strictEqual((out.match(/class="month-body" id=/g) || []).length, 2, 'each month has its own body');
});

process.stdout.write('\nfrozen reports\n');

const ANCHOR = '2026-10-06';
const REPORT_SETTINGS = { mbBase: 1048576, minMb: 1, highlightMb: 50 };

test('the first freeze falls due a set number of months after the anchor', () => {
  const empty = archiveIndex.emptyIndex({ anchor: ANCHOR, everyMonths: 5 });
  assert.strictEqual(archiveIndex.dueIso(empty), '2027-03-06');
  assert.strictEqual(archiveIndex.isDue(empty, '2027-03-05'), false);
  assert.strictEqual(archiveIndex.isDue(empty, '2027-03-06'), true);
});

test('after that it counts from the newest data a frozen report covers', () => {
  const first = archiveIndex.addArchive(archiveIndex.emptyIndex({ anchor: ANCHOR, everyMonths: 5 }), {
    file: 'usage-2027-03-10.html',
    from: '2026-10-06',
    to: '2027-03-10',
    frozenAt: '2027-03-10',
  });
  assert.strictEqual(archiveIndex.dueIso(first), '2027-08-10');
  assert.strictEqual(archiveIndex.lastCoveredIso(first), '2027-03-10');
});

test('a run that is late still freezes, and does not freeze twice in a day', () => {
  const empty = archiveIndex.emptyIndex({ anchor: ANCHOR, everyMonths: 5 });
  assert.strictEqual(archiveIndex.isDue(empty, '2027-09-01'), true, 'months late is still due');

  const frozenToday = archiveIndex.addArchive(empty, {
    file: 'usage-2027-03-06.html',
    from: '2026-10-06',
    to: '2026-10-12',
    frozenAt: '2027-03-06',
  });
  assert.strictEqual(archiveIndex.hasFrozenOn(frozenToday, '2027-03-06'), true);
});

test('the index survives a round trip and rejects nonsense', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kogan-freeze-'));
  const file = path.join(dir, 'archive', 'archives.json');

  assert.strictEqual(archiveIndex.loadIndex(file), null, 'missing file reads as no archive');

  let index = archiveIndex.emptyIndex({ anchor: ANCHOR, everyMonths: 5 });
  index = archiveIndex.addArchive(index, { file: 'usage-2027-03-06.html', from: '2026-10-06', to: '2026-10-12', frozenAt: '2027-03-06' });
  index = archiveIndex.addArchive(index, { file: 'usage-2026-11-06.html', from: '2026-10-06', to: '2026-11-06', frozenAt: '2026-11-06' });
  archiveIndex.saveIndex(file, index);

  const back = archiveIndex.loadIndex(file);
  assert.deepStrictEqual(archiveIndex.listFiles(back), ['usage-2026-11-06.html', 'usage-2027-03-06.html']);
  assert.strictEqual(back.anchor, ANCHOR);

  fs.writeFileSync(file, '{ "version": 1 }');
  assert.throws(() => archiveIndex.loadIndex(file), /unexpected shape/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('the report links to the frozen copies and they link back', () => {
  const nav = {
    currentHref: 'https://example.test/repo/',
    entries: [
      {
        file: 'usage-2027-03-06.html',
        href: 'https://example.test/repo/archive/usage-2027-03-06.html',
        from: '2026-10-06',
        to: '2027-03-06',
        frozenAt: '2027-03-06',
      },
    ],
  };
  const out = renderReport({
    analyses: [analysis],
    generatedAt: '2027-03-06 08:00 (Australia/Sydney)',
    archiveNav: nav,
    settings: REPORT_SETTINGS,
  });
  assert.ok(out.includes('https://example.test/repo/archive/usage-2027-03-06.html'), 'link to the frozen copy');
  assert.ok(out.includes('href="https://example.test/repo/"'), 'link back to the current report');
  assert.ok(out.includes('2026-10-06 → 2027-03-06'), 'the period is shown on the link');

  const plain = renderReport({
    analyses: [analysis],
    generatedAt: '2026-10-13 08:00 (Australia/Sydney)',
    settings: REPORT_SETTINGS,
  });
  assert.ok(!plain.includes('<nav class="archive-nav">'), 'no navigation before the first freeze');
});

test('a run freezes a copy of the report it just published', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kogan-freeze-run-'));
  const archiveDir = path.join(dir, 'pages', 'archive');
  const report = path.join(dir, 'usage-report.html');

  const run = childProcess.spawnSync(
    process.execPath,
    [
      path.join(ROOT, 'src', 'index.js'),
      '--fixture',
      FIXTURE,
      '--mask-numbers',
      '--out',
      report,
      '--archive-dir',
      archiveDir,
      '--base-url',
      'https://example.test/repo/',
      '--archive-anchor',
      ANCHOR,
      '--archive-today',
      '2027-03-06',
    ],
    { encoding: 'utf8' }
  );
  assert.strictEqual(run.status, 0, run.stdout + run.stderr);

  const frozen = path.join(archiveDir, 'usage-2027-03-06.html');
  assert.ok(fs.existsSync(frozen), 'the frozen copy is written');
  assert.deepStrictEqual(
    fs.readFileSync(frozen),
    fs.readFileSync(report),
    'the frozen copy is the published report, byte for byte'
  );

  const index = archiveIndex.loadIndex(path.join(archiveDir, 'archives.json'));
  assert.deepStrictEqual(archiveIndex.listFiles(index), ['usage-2027-03-06.html']);
  assert.strictEqual(index.archives[0].from, '2026-10-06');
  assert.strictEqual(index.archives[0].to, '2026-10-09', 'the period the report covers');
  assert.strictEqual(index.anchor, ANCHOR);

  // A second run the same day must not freeze again.
  const again = childProcess.spawnSync(
    process.execPath,
    [
      path.join(ROOT, 'src', 'index.js'),
      '--fixture',
      FIXTURE,
      '--mask-numbers',
      '--out',
      path.join(dir, 'second.html'),
      '--archive-dir',
      archiveDir,
      '--base-url',
      'https://example.test/repo/',
      '--archive-anchor',
      ANCHOR,
      '--archive-today',
      '2027-03-06',
    ],
    { encoding: 'utf8' }
  );
  assert.strictEqual(again.status, 0, again.stdout + again.stderr);
  assert.strictEqual(
    archiveIndex.listFiles(archiveIndex.loadIndex(path.join(archiveDir, 'archives.json'))).length,
    1
  );
  fs.rmSync(dir, { recursive: true, force: true });
});

test('paused names are parsed and marked on accounts', () => {
  const env = {
    KOGAN_ACCOUNTS: '0400123456:999999:DAD,0400234567:888888:MUM',
    KOGAN_PAUSED: 'MUM',
  };
  assert.deepStrictEqual(parsePausedNames(env), ['MUM']);
  const accounts = collectAccounts(env);
  assert.strictEqual(accounts.length, 2);
  assert.strictEqual(accounts[0].paused, false);
  assert.strictEqual(accounts[1].paused, true);
  assert.deepStrictEqual(parsePausedNames({ KOGAN_PAUSED: 'mum, DAD;mum' }), ['mum', 'DAD']);
});

test('renderReport shows paused accounts without dropping totals', () => {
  const html = fs.readFileSync(FIXTURE, 'utf8');
  const analysis = cleanUsage(parseUsageHtml(html), { minMb: 1, highlightMb: 50, highlightDayMb: 600 });
  analysis.scope = 'account-1';
  analysis.months = 6;
  analysis.type = 'Data';
  const out = renderReport({
    analyses: [analysis],
    generatedAt: '2026-12-04 10:00 (Australia/Sydney)',
    settings: { mbBase: 1048576, minMb: 1, highlightMb: 50, highlightDayMb: 600 },
    pausedAccounts: ['MUM'],
  });
  assert.ok(out.includes('paused-note'));
  assert.ok(out.includes('data-paused-accounts="MUM"'));
  assert.ok(out.includes('服務暫停中') || out.includes('Paused service'));
  assert.ok(out.includes('MUM'));
});

test('F5 WAF rejection page is recognised with its support ID', () => {
  const page =
    'The requested URL was rejected. Please consult with your administrator.\n\nYour support ID is: 13177458653705444765';
  assert.strictEqual(isWafBlockPage(page), true);
  assert.strictEqual(extractSupportId(page), '13177458653705444765');
  assert.strictEqual(isWafBlockPage('<html>ok</html>'), false);
  assert.strictEqual(extractSupportId('<html>ok</html>'), null);
});

const DASHBOARD_HTML = `<!DOCTYPE html><html><body>
<div class="easy-pie-chart easy-pie-chart--tall col-sm-6">
  <p><small>Data used</small></p>
  <div class="number bounce col-xs-6" data-percent="0%" data-color="#ee433a" >
    <canvas height="132" width="132" style="height: 120px; width: 120px;"></canvas>
    <p>15GB</p>
    <small>
      of
      230GB
    </small>
  </div>
</div>
</body></html>`;

test('parseDashboardUsage reads the Data used pie chart', () => {
  const d = parseDashboardUsage(DASHBOARD_HTML);
  assert.strictEqual(d.ok, true);
  assert.strictEqual(d.usedText, '15GB');
  assert.strictEqual(d.allowanceText, '230GB');
  approx(d.usedMb, 15 * 1024);
  approx(d.allowanceMb, 230 * 1024);
  assert.strictEqual(parseDashboardUsage('<html><body>no chart</body></html>').ok, false);
});

test('renderReport disables the daily chart for a dashboard-only account', () => {
  const out = renderReport({
    analyses: [],
    fallbackAccounts: [
      {
        account: '0412345678',
        owner: 'KID1',
        scope: 'account-1',
        dashboard: { ok: true, usedText: '15GB', allowanceText: '230GB', usedMb: 15360, allowanceMb: 235520 },
        errorCode: 'WAF_BLOCKED',
        errorMessage: 'Request rejected by the site WAF',
        fetchedAt: '2026-12-19 11:00 (Australia/Sydney)',
        lastDetailAt: '2026-12-03 07:10 (Australia/Sydney)',
      },
    ],
    generatedAt: '2026-12-19 11:00 (Australia/Sydney)',
    settings: { mbBase: 1048576, minMb: 1, highlightMb: 50, highlightDayMb: 600 },
  });
  assert.ok(out.includes('data-fallback="true"'));
  assert.ok(out.includes('data-detail-unavailable="true"'));
  assert.ok(out.includes('aria-disabled="true"'));
  assert.ok(out.includes('data-fallback-accounts="1"'));
  assert.ok(out.includes('15GB'));
  assert.ok(out.includes('230GB'));
  assert.ok(out.includes('2026-12-03 07:10'));
  assert.ok(out.includes('WAF_BLOCKED'));
  // No interactive chart or day-detail controls are rendered for this account.
  const start = out.indexOf('data-fallback="true"');
  assert.ok(start !== -1);
  const section = out.slice(start, out.indexOf('</section>', start) + '</section>'.length);
  assert.ok(!section.includes('class="chart-row"'));
  assert.ok(!section.includes('data-filter-bar'));
});

test('detail snapshot keeps old days, replaces fresh days and masks numbers', () => {
  const old = [
    { date: '01/10/2026', time: '10:00:00', type: 'Domestic Data', country: 'Australia', number: 'Internet', durationMB: '10 MB', charged: 'From Pack' },
    { date: '09/10/2026', time: '16:00:00', type: 'Domestic Data', country: 'Australia', number: 'Internet', durationMB: '5 MB', charged: 'From Pack' },
  ];
  const fresh = [
    { date: '09/10/2026', time: '16:00:00', type: 'Domestic Data', country: 'Australia', number: 'Internet', durationMB: '6 MB', charged: 'From Pack' },
    { date: '10/10/2026', time: '09:00:00', type: 'Australia Mobile', country: 'Australia', number: '61400000001', durationMB: '00:03', charged: '$0.00' },
  ];
  const merged = mergeRowsByDay(old, fresh);
  assert.strictEqual(merged.length, 3);
  assert.ok(merged.some((r) => r.date === '01/10/2026'));
  assert.ok(merged.some((r) => r.date === '09/10/2026' && r.durationMB === '6 MB'));
  assert.ok(!merged.some((r) => r.date === '09/10/2026' && r.durationMB === '5 MB'));

  const safe = sanitiseRows(merged);
  assert.strictEqual(safe.find((r) => r.number === '61400000001'), undefined);
  assert.ok(safe.some((r) => r.number === '614*****001'));
});

test('fallback account with a snapshot shows last successful detail marked stale', () => {
  const html = fs.readFileSync(FIXTURE, 'utf8');
  const parsed = parseUsageHtml(html);
  const staleAnalysis = cleanUsage(parsed, { minMb: 1, highlightMb: 50, highlightDayMb: 600 });
  staleAnalysis.scope = 'account-1';
  staleAnalysis.msisdn = '0412345678';
  staleAnalysis.owner = 'KID1';
  staleAnalysis.requestedMonths = 6;
  staleAnalysis.requestedType = 'Data';

  const out = renderReport({
    analyses: [],
    fallbackAccounts: [
      {
        account: '0412345678',
        owner: 'KID1',
        scope: 'account-1',
        dashboard: { ok: true, usedText: '15GB', allowanceText: '230GB', usedMb: 15360, allowanceMb: 235520 },
        errorCode: 'WAF_BLOCKED',
        errorMessage: 'blocked by the site WAF',
        fetchedAt: '2026-12-19 11:00 (Australia/Sydney)',
        lastDetailAt: '2026-12-03 07:10 (Australia/Sydney)',
        staleAnalysis,
      },
    ],
    generatedAt: '2026-12-19 11:00 (Australia/Sydney)',
    settings: { mbBase: 1048576, minMb: 1, highlightMb: 50, highlightDayMb: 600 },
    maskNumbers: true,
  });
  assert.ok(out.includes('data-stale-account="true"'));
  assert.ok(out.includes('data-stale-detail="true"'));
  assert.ok(out.includes('data-stale-accounts="1"'));
  assert.ok(out.includes('Last successful data') || out.includes('上次成功資料'));
  assert.ok(out.includes('2026-12-03 07:10'));
  assert.ok(out.includes('15GB') && out.includes('230GB'));
  assert.ok(out.includes('may not match the older detail below') || out.includes('與下方舊明細可能不一致'));
  // The snapshot's detail chart is rendered (not disabled).
  assert.ok(out.includes('class="chart-row"'));
  assert.ok(!out.includes('data-fallback="true"'));
});

process.stdout.write(`\n${passed} passed, ${failed} failed\n`);
process.exitCode = failed ? 1 : 0;
