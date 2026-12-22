import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { researchLimit } from '../../tools/point_b_agentic.mjs';
import { codes, usable, cutoff, start } from './archive.mjs';
// Existing v1 replay contract, isolated from the Python-only v2 below.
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

// V2 transfers archive rows and verifies the frozen Python artifact. No JS scoring.
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const research = JSON.parse(readFileSync(new URL('./universe.json', import.meta.url), 'utf8'))
  .symbols.filter(r => r.archive === 'research' && r.roles.length === 1 && r.roles[0] === 'research')
  .map(r => r.ticker);
const isoDay = d => typeof d === 'string' && /^\d{4}-\d\d-\d\d$/.test(d) &&
  new Date(d).toISOString().slice(0, 10) === d;

export function patternV2Input({ stage, through, sets, kospi = {} }) {
  assert(['development', 'validation', 'forward'].includes(stage) && isoDay(through), 'RESEARCH_LOCKED');
  const tapes = {};
  const dates = new Set();
  for (const k of Object.keys(sets).sort()) {
    const primary = codes.includes(k);
    assert(primary || (stage === 'validation' && research.includes(k)), 'RESEARCH_LOCKED');
    const forward = stage === 'forward';
    const rows = forward ? sets[k].forward : primary ? sets[k].learn : sets[k].validation;
    const first = forward ? '2026-12-23' : primary ? start : '2026-05-13';
    const last = forward ? through : primary ? cutoff(k) : '2026-12-22';
    assert(Array.isArray(rows) && rows.length);
    let previous;
    for (const {date} of rows) {
      assert(isoDay(date) && date >= first && date <= last && date <= through &&
        (!previous || date > previous), 'RESEARCH_LOCKED');
      dates.add(date);
      previous = date;
    }
    if (!primary) {
      assert(rows[0].date === first && rows[60]?.date === '2026-08-10' &&
        rows[61]?.date === '2026-08-11' &&
        rows.every(r => ![0,6].includes(new Date(r.date).getUTCDay())), 'VALIDATION_WARMUP');
    }
    tapes[k] = rows;
  }
  assert(dates.has(through) && Object.keys(kospi).every(d => dates.has(d)), 'RESEARCH_LOCKED');
  assert(stage !== 'validation' || Object.keys(tapes).some(k => research.includes(k)));
  return Buffer.from(JSON.stringify({
    version:'swing-pattern-input-v2', stage, through, decisionEligible:false, tapes, kospi,
  }));
}

export function readPatternV2(bytes, input, pinnedSha256) {
  assert.equal(sha256(bytes), pinnedSha256, 'PATTERN_OUTPUT_CHANGED');
  const artifact = JSON.parse(bytes);
  assert.equal(artifact.inputHash, sha256(input), 'PATTERN_INPUT_CHANGED');
  const source = JSON.parse(input);
  assert(artifact.version === 'swing-pattern-output-v2' && artifact.decisionEligible === false &&
    artifact.stage === source.stage && artifact.through === source.through);
  const seen = new Set();
  for (const {ticker, date, at, entryMinute, score} of artifact.rows) {
    const id = [ticker, date, at, score.targetPct].join('/');
    assert(!seen.has(id) && source.tapes[ticker]?.some(d => d.date === date &&
      at >= d.sessionStartMinute && at < d.continuousLast) && entryMinute === at + 1);
    assert(score.version === 'v2' && score.decisionEligible === false && [3,7].includes(score.targetPct));
    assert(['OK','INSUFFICIENT','MISSING','HALT_RECOVERY'].includes(score.status));
    const ok = score.status === 'OK';
    assert(ok ? score.days >= 10 && score.baseDays >= 3 && typeof score.edge === 'boolean' : score.edge === null);
    for (const key of ['hitRate','baseRate','lift','lower','expectedNet'])
      assert(ok ? Number.isFinite(score[key]) : score[key] === null);
    seen.add(id);
  }
  return artifact.rows;
}
