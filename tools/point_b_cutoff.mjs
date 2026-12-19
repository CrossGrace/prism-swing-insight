import {openTime, timestamp} from '../dashboard/swing/policy-lab/runtime/v3-market.mjs';

// Keep the last three digits out of Date.parse. SQLite publication receipts
// have millisecond precision, so flooring is conservative for their lookup.
export function micros(value) {
  if (typeof value !== 'string' || value.endsWith('-00:00') || value.includes('T24:')) return NaN;
  const ms = timestamp(value);
  const fraction = /\.(\d+)/.exec(value)?.[1] ?? '';
  const us = ms * 1000 + Number(fraction.padEnd(6, '0').slice(3));
  return Number.isSafeInteger(us) ? us : NaN;
}

const issued = new WeakSet();

export function freezePointBCutoff(date, clock = Date.now) {
  const sample = clock();
  const asOf = typeof sample === 'string' ? sample : new Date(sample).toISOString();
  const us = micros(asOf);
  if (!(us >= openTime(date, 480) * 1000 && us < openTime(date, 530) * 1000))
    throw new Error('INVALID_POINT_B_CUTOFF');
  const cutoff = Object.freeze({date, asOf, us});
  issued.add(cutoff);
  return cutoff;
}

export function checkCutoff(cutoff, date, ticker, mode, now, row) {
  if (!issued.has(cutoff) || date !== cutoff.date || ticker !== '010060' || mode !== 'observed'
      || !(now * 1000 >= cutoff.us) || (row && micros(row.as_of) !== cutoff.us))
    throw new Error('INVALID_POINT_B_CUTOFF');
}

// A statement can carry its own acquisition times and nested citations.
// Check them before packing discards the original timestamps.
export function eligibleStatement(item, limit) {
  if (!item || item.reconstructed) return false;
  const at = item.availableAt == null ? limit : micros(item.availableAt);
  return at <= limit && ['observedAt', 'capturedAt', 'publishedAt', 'lastUpdatedAt', 'generatedAt']
    .every(field => item[field] == null || micros(item[field]) <= at)
    && (item.sources == null || Array.isArray(item.sources)
      && item.sources.every(source => eligibleStatement(source, at)));
}

export function eligibleEvidence(row, cutoff) {
  return Array.isArray(row?.evidence) && row.evidence.length > 0
    && row.evidence.every(item => micros(item?.availableAt) <= cutoff.us && eligibleStatement(item, cutoff.us))
    && row.opinion?.evidence_ids?.length > 0 && Array.isArray(row.opinion.evidence_ids)
    && row.opinion.evidence_ids.every(id => row.evidence.some(item => item.id === id));
}
