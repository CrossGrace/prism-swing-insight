import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';

export const codes = ['005850', '005930', '010060'];
export const cutoff = (ticker) => (ticker === '005930' ? '2026-07-08' : '2026-07-10');
export const start = '2025-12-22';
const hhmm = (s) => Number(s.slice(0, 2)) * 60 + Number(s.slice(3, 5));

// Date selection occurs in SQLite before decoding any OHLCV. KRX opens at/after 00:00 UTC.
export function bars(db, ticker, interval, first, last, now = new Date()) {
  assert(codes.includes(ticker) && ['1d', '1m'].includes(interval));
  assert([first, last].every((d) => /^\d{4}-\d\d-\d\d$/.test(d)) && first <= last);
  assert(
    (first >= (interval === '1m' ? start : '2024-02-01') && last <= cutoff(ticker)) ||
      first >= (interval === '1m' ? '2026-12-23' : '2026-12-22'),
    'SEALED_OR_SEEN_RANGE',
  );
  const forward = first >= '2026-12-22';
  const certify = forward && interval === '1d';
  const byDay = new Map();
  if (
    certify &&
    !db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='research_closes'").get()
  ) {
    return byDay;
  }
  // DB1 times are UTC with six fractional digits. Freeze each forward day at
  // midnight KST. Rank only timely revisions, then check the winning receipt.
  const timely = forward
    ? `AND end <= available AND available <= written AND written <= ?
    AND written < substr(start,1,10)||'T15:00:00.000000+00:00'`
    : '';
  const proof = certify
    ? `JOIN research_closes c ON c.bar_id=b.id AND c.symbol=b.symbol
    AND c.day=substr(b.start,1,10)
    AND c.price=CAST(json_extract(b.ohlcv,'$.close') AS INTEGER)
    AND length(c.source_id)=64 AND c.source_id NOT GLOB '*[^0-9a-f]*'
    AND c.received BETWEEN b.end AND c.verified
    AND c.auction_received BETWEEN b.end AND c.verified
    AND c.verified >= b.written AND c.verified <= ?
    AND c.verified < c.day||'T15:00:00.000000+00:00'`
    : '';
  const query = db.prepare(`SELECT b.start,b.ohlcv,b.confirmed FROM (
    SELECT *,row_number() OVER (PARTITION BY start ORDER BY available DESC,rowid DESC) AS rn
    FROM db1_bars WHERE symbol=? AND interval=? AND origin='receipt' AND basis='unadjusted'
    AND start>=? AND start<? ${timely}) b ${proof} WHERE rn=1 ORDER BY b.start`);
  const asOf = now.toISOString().replace('Z', '000+00:00');
  const params = [ticker, interval, first, last + 'T23:59:59'];
  if (forward) params.push(asOf);
  if (certify) params.push(asOf);
  for (const row of query.iterate(...params)) {
    if (!row.confirmed || !row.ohlcv) continue;
    const date = row.start.slice(0, 10);
    const minute = hhmm(row.start.slice(11, 16)) + 540;
    const raw = JSON.parse(row.ohlcv);
    const [open, high, low, close, volume] = ['open', 'high', 'low', 'close', 'volume'].map((k) =>
      Number(raw[k]),
    );
    assert([open, high, low, close, volume].every((v) => Number.isSafeInteger(v) && v > 0));
    assert(low <= Math.min(open, close) && high >= Math.max(open, close));
    if (!byDay.has(date)) byDay.set(date, []);
    byDay.get(date).push({ minute, open, high, low, close, volume });
  }
  return byDay;
}

export function ingest(file, mode, now = new Date()) {
  assert(['development', 'forward'].includes(mode), 'HOLDOUT_LOCKED');
  const today = new Date(now.valueOf() + 9 * 3600000).toISOString();
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec('BEGIN');
    const cfg = JSON.parse(db.prepare('SELECT calendar FROM db1_config').get().calendar);
    assert(cfg.minute_research === 1 && cfg.watch_prices === 1);
    assert.deepEqual(cfg.symbols, codes);
    assert(cfg.coverage.from <= '2024-02-01' && cfg.coverage.to >= today.slice(0, 10), 'CALENDAR_COVERAGE');
    const sets = {},
      coverage = {};
    const hash = createHash('sha256');
    for (const code of codes) {
      const last = cutoff(code);
      const dev = cfg.sessions.filter((s) => s.date >= start && s.date <= last);
      const history = cfg.sessions.filter((s) => s.date >= '2024-02-01' && s.date < start);
      const future =
        mode === 'forward'
          ? cfg.sessions.filter((s) => s.date >= '2026-12-23' && s.date + 'T' + s.close < today.slice(0, 16))
          : [];
      const day = bars(db, code, '1d', '2024-02-01', last);
      const minute = bars(db, code, '1m', start, last);
      if (future.length) {
        for (const [d, v] of bars(db, code, '1m', '2026-12-23', future.at(-1).date, now)) minute.set(d, v);
        for (const [d, v] of bars(db, code, '1d', '2026-12-22', future.at(-1).date, now)) day.set(d, v);
      }
      const gaps = [],
        missingDaily = [];
      function rows(sessions, initial) {
        return sessions.map(({ date, open, close }, i) => {
          const bs = minute.get(date) ?? [];
          const sessionStartMinute = hhmm(open),
            continuousLast = hhmm(close) - 11;
          const priorCompleteClose = day.get(i ? sessions[i - 1].date : initial)?.[0].close;
          const missing = continuousLast + 1 - sessionStartMinute - bs.length;
          if (missing || !priorCompleteClose) gaps.push({ date, missing, noPrior: !priorCompleteClose });
          assert(bs.every((b) => b.minute >= sessionStartMinute && b.minute <= continuousLast));
          return { date, sessionStartMinute, continuousLast, priorCompleteClose, bars: bs, missing };
        });
      }
      const daily = history.map(({ date }, i) => {
        const b = day.get(date)?.[0];
        if (!b) missingDaily.push(date);
        return { date, ...b, priorCompleteClose: i ? day.get(history[i - 1].date)?.[0].close : null };
      });
      const learn = rows(dev, history.at(-1).date),
        forward = rows(future, '2026-12-22');
      const usable = (days) =>
        days.length > 0 &&
        days.every((d) => d.priorCompleteClose && d.bars.length && d.bars.at(-1).minute === d.continuousLast);
      const developmentComplete = usable(learn.slice(61));
      sets[code] = { learn, forward, daily };
      hash.update(code).update(JSON.stringify(sets[code]));
      coverage[code] = {
        complete: mode === 'forward' ? usable(forward) : developmentComplete,
        developmentComplete,
        warmupGaps: gaps.filter((g) => g.date <= learn[60]?.date),
        gaps,
        missingDaily,
        expected: learn.length,
        forward: forward.length,
        missingMinutes: (mode === 'forward' ? forward : learn).reduce((a, b) => a + b.missing, 0),
      };
    }
    return { sets, coverage, digest: hash.digest('hex') };
  } finally {
    db.close();
  }
}
