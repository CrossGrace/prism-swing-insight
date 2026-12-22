import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';

export const codes = ['005850', '005930', '010060'];
export const cutoff = (ticker) => (ticker === '005930' ? '2026-07-08' : '2026-07-10');
export const start = '2025-12-22';
const hhmm = (s) => Number(s.slice(0, 2)) * 60 + Number(s.slice(3, 5));

// Date selection occurs in SQLite before decoding any OHLCV. KRX opens at/after 00:00 UTC.
export function bars(db, ticker, interval, first, last) {
  assert(codes.includes(ticker) && ['1d', '1m'].includes(interval));
  assert([first, last].every((d) => /^\d{4}-\d\d-\d\d$/.test(d)) && first <= last);
  assert(
    (first >= (interval === '1m' ? start : '2024-02-01') && last <= cutoff(ticker)) ||
      first >= (interval === '1m' ? '2026-12-23' : '2026-12-22'),
    'SEALED_OR_SEEN_RANGE',
  );
  const query = db.prepare(`SELECT start,ohlcv,confirmed FROM (
  SELECT start,ohlcv,confirmed,row_number() OVER (PARTITION BY start ORDER BY available DESC) AS rn
  FROM db1_bars WHERE symbol=? AND interval=? AND origin='receipt' AND basis='unadjusted'
  AND start>=? AND start<?) WHERE rn=1 ORDER BY start`);
  const byDay = new Map();
  for (const row of query.iterate(ticker, interval, first, last + 'T23:59:59')) {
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
  assert(['development', 'forward'].includes(mode));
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
        for (const [d, v] of bars(db, code, '1m', '2026-12-23', future.at(-1).date)) minute.set(d, v);
        for (const [d, v] of bars(db, code, '1d', '2026-12-22', future.at(-1).date)) day.set(d, v);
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
      const complete = [...learn, ...forward].every(
        (d) => d.priorCompleteClose && d.bars.length && d.bars.at(-1).minute === d.continuousLast,
      );
      sets[code] = { learn, forward, daily };
      hash.update(code).update(JSON.stringify(sets[code]));
      coverage[code] = {
        complete,
        gaps,
        missingDaily,
        expected: learn.length,
        forward: forward.length,
        missingMinutes: gaps.reduce((a, b) => a + b.missing, 0),
      };
    }
    return { sets, coverage, digest: hash.digest('hex') };
  } finally {
    db.close();
  }
}
