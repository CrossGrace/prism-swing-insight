import { researchLimit } from '../../tools/point_b_agentic.mjs';
import { codes, usable } from './archive.mjs';
export const mean = (a) => (a.length ? a.reduce((s, v) => s + v, 0) / a.length : null);
const median = (a) => a.sort((a, b) => a - b)[Math.floor(a.length / 2)];

export function trend(days, i) {
  if (
    i < 25 ||
    days.slice(i - 25, i).some((d) => !d.bars.length || d.bars.at(-1).minute !== d.continuousLast) ||
    days.slice(i - 20, i).some((d) => !d.priorCompleteClose)
  )
    return null;
  const close = days.slice(i - 25, i).map((d) => d.bars.at(-1).close);
  const ma = mean(close.slice(-20));
  const vol = mean(
    days.slice(i - 20, i).map((d) => {
      const hi = Math.max(...d.bars.map((b) => b.high));
      const lo = Math.min(...d.bars.map((b) => b.low));
      return (100 * (hi - lo)) / d.priorCompleteClose;
    }),
  );
  return {
    vol,
    below: close.at(-1) < ma && ma < mean(close.slice(0, 20)),
    distance: 100 * (close.at(-1) / ma - 1),
  };
}

// Label starts after the signal becomes actionable. Neither the query bar nor an
// unfinished third day may supply a label. Missing paths are censored.
export function outcome(days, i, minute) {
  const span = days.slice(i, i + 3);
  if (span.length !== 3 || !span.every(usable)) return null;
  const path = span.flatMap((d, j) => (j ? d.bars : d.bars.filter((b) => b.minute >= minute)));
  if (!path.length || path[0].minute !== minute) return null;
  const entry = path[0].open,
    stop = entry * 0.95,
    target = researchLimit(entry * 1.07, true);
  const result = (kind, px) => ({
    through: span.at(-1).date,
    kind,
    net: 100 * ((px * 0.995) / (entry * 1.003) - 1),
  });
  for (const b of path) {
    if (b.low <= stop) return result('STOP', Math.min(stop, b.open));
    if (b.high * 0.998 >= target) return result('TARGET', target);
  }
  return result('TIME', path.at(-1).close);
}
const partial = (d, at) => d.bars.filter((b) => b.minute < at);
const total = (bs) => bs.reduce((s, b) => s + b.volume, 0);
const bucket = (dip) => (dip >= 10 ? 10 : dip >= 7 ? 7 : 5);
export function observations(tapes) {
  const index = Object.fromEntries(codes.map((k) => [k, new Map(tapes[k].map((d) => [d.date, d]))]));
  const rows = [];
  for (const ticker of codes) {
    const days = tapes[ticker];
    for (let i = 25; i < days.length; i++) {
      const d = days[i],
        t = trend(days, i);
      if (!d.priorCompleteClose || !(t?.vol > 0)) continue;
      for (let at = d.sessionStartMinute + 60; at < d.continuousLast; at += 60) {
        const bs = partial(d, at);
        // Check only elapsed gaps. Never substitute a stale close for the most recent minute.
        if (!usable({ priorCompleteClose: d.priorCompleteClose, bars: bs, continuousLast: at - 1,
          missing: at - d.sessionStartMinute - bs.length, gaps: d.gaps?.filter(g => g.minute < at) })) continue;
        const close = bs.at(-1).close;
        const low = Math.min(...bs.map((b) => b.low));
        const dip = 100 * (1 - low / d.priorCompleteClose);
        if (dip < 5) continue;
        const peers = codes.filter((k) => k !== ticker).map((k) => index[k].get(d.date));
        const peerPx = peers.map((x) => x?.bars.find((b) => b.minute === at - 1)?.close);
        if (!peerPx.every(Number.isFinite) || peers.some((p) => !p.priorCompleteClose)) continue;
        const relative =
          100 * (close / d.priorCompleteClose - mean(peers.map((p, j) => peerPx[j] / p.priorCompleteClose)));
        const volume = total(bs);
        const usual = median(days.slice(i - 20, i).map((x) => total(partial(x, at))));
        if (!usual || !volume) continue;
        const vwap = bs.reduce((s, b) => s + b.close * b.volume, 0) / volume;
        const features = [
          dip / t.vol,
          (100 * (close / low - 1)) / t.vol,
          (at - d.sessionStartMinute) / 360,
          Math.log(volume / usual),
          (100 * (close / vwap - 1)) / t.vol,
          t.distance / t.vol,
          relative / t.vol,
        ];
        rows.push({
          ticker,
          date: d.date,
          at,
          close,
          bucket: bucket(dip),
          features,
          label: outcome(days, i, at + 1),
        });
      }
    }
  }
  return rows;
}

function uniqueDates(rows) {
  const dates = new Set();
  return rows.filter((r) => !dates.has(r.date) && dates.add(r.date));
}
export function predict(query, rows) {
  const month = query.date.slice(0, 7);
  const train = rows.filter((r) => r.label && r.label.through.slice(0, 7) < month);
  const base = uniqueDates(train.filter((r) => r.ticker === query.ticker && r.bucket === query.bucket));
  const distance = (r) => r.features.reduce((s, v, i) => s + (v - query.features[i]) ** 2, 0);
  const near = uniqueDates(train.sort((a, b) => distance(a) - distance(b))).slice(0, 10);
  if (base.length < 3 || near.length < 10) return null;
  const hit = (r) => Number(r.label.kind === 'TARGET');
  const net = (r) => r.label.net;
  const shrink = (fn) => (mean(near.map(fn)) * near.length + 10 * mean(base.map(fn))) / (near.length + 10);
  const probability = shrink(hit),
    expected = shrink(net),
    prior = mean(base.map(hit));
  return {
    n: near.length,
    base: base.length,
    prior,
    probability,
    expected,
    edge: expected > 0 && probability >= prior,
  };
}
