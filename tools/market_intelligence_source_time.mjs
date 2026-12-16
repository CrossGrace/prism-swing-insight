import {kstDate} from '../dashboard/swing/policy-lab/runtime/macro-context.mjs';
import {timestamp} from '../dashboard/swing/policy-lab/runtime/v3-market.mjs';

// Search dates and last_updated can be calendar days. An *_at field is an instant.
// No host timezone fallback, invented midnight or rounding across the receipt cutoff.
export function sourceInstant(value) {
  if (typeof value !== 'string' || /[.,]\d{4}|T24:|-00:?00$/.test(value)) return NaN;
  return timestamp(value.replace(/([+-]\d\d)(\d\d)$/, '$1:$2'));
}

function reconcile(dayOrTime, instants, limit) {
  let day = null, at = null, raw = null;
  if (typeof dayOrTime === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(dayOrTime)) {
    day = dayOrTime;
    if (new Date(day).toJSON()?.slice(0,10) !== day || day > kstDate(limit)) return null;
  } else instants.unshift(dayOrTime);
  for (const value of instants) {
    if (value == null || value === '') continue;
    const ms = sourceInstant(value);
    if (!(ms <= limit) || (day && kstDate(ms) !== day) || (at !== null && at !== ms)) return null;
    at = ms;
    raw ??= value;
  }
  return {raw:raw ?? day, date:at === null ? day : kstDate(at), at:at === null ? null : new Date(at).toISOString()};
}

export function sourceTimes(source, limit) {
  if (!Number.isFinite(limit) || !source) return null;
  const published = reconcile(source.date, [source.published_at, source.publishedAt], limit);
  const updated = reconcile(source.last_updated, [source.last_updated_at, source.lastUpdatedAt], limit);
  return published && updated ? {published,updated} : null;
}
