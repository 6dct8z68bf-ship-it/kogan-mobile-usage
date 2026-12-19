'use strict';

/**
 * Parse the "Data used" pie chart from the signed-in dashboard (the page the
 * sign-in POST redirects to). Unlike /service/usage this page has stayed
 * stable, so it is the fallback source when the usage page is blocked.
 *
 * The markup looks like:
 *   <div class="easy-pie-chart ...">
 *     <p><small>Data used</small></p>
 *     <div class="number ...">
 *       <canvas ...></canvas>
 *       <p>15GB</p>
 *       <small>of 230GB</small>
 *     </div>
 *   </div>
 *
 * Values are returned exactly as shown on the page (usedText / allowanceText)
 * alongside their MB conversion so the report can display the source value
 * without normalising it.
 */

const SIZE = '(?:KIB|MIB|GIB|TIB|PIB|KB|MB|GB|TB|PB|B)';
const SIZE_WITH_NUMBER = `([0-9]+(?:[.,][0-9]+)?\\s*${SIZE})`;

const { parseDurationOrSize } = require('./units');

/** Return the slice of HTML that holds the "Data used" easy-pie-chart. */
function extractDataUsedSegment(html) {
  const text = String(html || '');
  const blockRe = /<div\b[^>]*class=["'][^"']*\beasy-pie-chart\b[^"']*["'][^>]*>/gi;
  let m;
  while ((m = blockRe.exec(text)) !== null) {
    const segment = text.slice(m.index, m.index + 2500);
    if (/Data\s+used/i.test(segment)) return segment;
  }
  // Fallback: look around the label wherever it appears.
  const idx = text.search(/Data\s+used/i);
  if (idx === -1) return null;
  return text.slice(Math.max(0, idx - 200), idx + 2000);
}

/**
 * @returns {{ok: true, usedMb: number, allowanceMb: number, usedText: string, allowanceText: string}
 *          | {ok: false, reason: string}}
 */
function parseDashboardUsage(html) {
  const segment = extractDataUsedSegment(html);
  if (!segment) return { ok: false, reason: 'DASHBOARD_USAGE_NOT_FOUND' };

  // Strip tags so the nested <p> / <small> layout does not matter.
  const plain = segment.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
  const re = new RegExp(`${SIZE_WITH_NUMBER}\\s+of\\s+${SIZE_WITH_NUMBER}`, 'i');
  const m = re.exec(plain);
  if (!m) return { ok: false, reason: 'DASHBOARD_USAGE_NOT_FOUND' };

  const usedText = m[1].replace(/\s+/g, '');
  const allowanceText = m[2].replace(/\s+/g, '');
  const used = parseDurationOrSize(usedText);
  const allowance = parseDurationOrSize(allowanceText);
  if (!used || used.kind !== 'size' || !allowance || allowance.kind !== 'size') {
    return { ok: false, reason: 'DASHBOARD_USAGE_UNPARSABLE' };
  }

  return {
    ok: true,
    usedMb: used.mb,
    allowanceMb: allowance.mb,
    usedText,
    allowanceText,
  };
}

module.exports = { parseDashboardUsage };
