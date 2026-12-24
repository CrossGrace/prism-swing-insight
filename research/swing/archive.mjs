import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { readFileSync, lstatSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { locate } from '../../tools/db1_locate.mjs';

const registry = JSON.parse(readFileSync(new URL('./universe.json', import.meta.url), 'utf8'));
assert.equal(registry.version, 1);
export const codes = registry.symbols.filter(r => r.archive === 'primary' && r.status === 'active')
  .map(r => r.ticker).sort();

// Only normalized, whole-minute source records qualify. A missing candle alone proves nothing.
export function classify(ticker, date, minute, record) {
  if (!record || record.ticker !== ticker || record.date !== date || record.minute !== minute)
    return 'UNKNOWN';
  if (record.source === 'collector' && record.failed === true) return 'COLLECT_FAIL';
  if (record.source === 'kis' && record.wholeMinute === true && record.volume === 0) return 'NO_TRADE';
  if (record.source !== 'KRX' || record.wholeMinute !== true) return 'UNKNOWN';
  if (record.halted === true && (record.volume === undefined || record.volume === 0)) return 'HALT';
  if (record.halted === false && record.volume === 0) return 'NO_TRADE';
  return 'UNKNOWN';
}

export function gapsFor(code, date, first, last, bars, evidence) {
  const seen = new Set(bars.map(b => b.minute));
  const gaps = [];
  for (let minute = first; minute <= last; minute++) {
    if (!seen.has(minute))
      gaps.push({ minute, reason: classify(code, date, minute, evidence?.(code, date, minute)) });
  }
  return gaps;
}

export function usable(d) {
  return Boolean(d.priorCompleteClose && d.bars.length && d.bars.at(-1).minute === d.continuousLast &&
    (!d.missing || (d.gaps?.length === d.missing &&
      d.gaps.every(g => ['HALT', 'NO_TRADE'].includes(g.reason)))));
}

export function segments(days) {
  const runs = [];
  let run;
  for (const day of days) {
    if (!usable(day)) {
      run = null;
      continue;
    }
    if (!run) runs.push(run = []);
    run.push(day);
  }
  return runs;
}
export const cutoff = (ticker) => (ticker === '005930' ? '2026-07-08' : '2026-07-10');
export const start = '2025-12-22';
const hhmm = (s) => Number(s.slice(0, 2)) * 60 + Number(s.slice(3, 5));

const hash = value => createHash('sha256').update(value).digest('hex');
const utc = now => now.toISOString().replace('Z', '000+00:00');

// Validate before reading any forward prices into a study, including direct bars() calls.
// The audit files belong to the collector's folder, which stays where it is when DB1 holds the database.
function latestAudit(db, now, file = db.prepare('PRAGMA database_list').get().file) {
  if (!file) return {}; // Pure in-memory simulations have no operational archive.
  function read(name) {
    const path = join(dirname(file), '..', name);
    const stat = lstatSync(path);
    assert(stat.isFile() && stat.uid === process.getuid() && !(stat.mode & 0o077), 'AUDIT_FILE');
    return JSON.parse(readFileSync(path, 'utf8'));
  }
  const { auditHash, ...report } = read('coverage.json');
  const state = read('audit-state.json');
  assert(state.auditHash === auditHash && report.as_of === state.as_of, 'AUDIT_RUN');
  assert.equal(hash(JSON.stringify(report)), auditHash, 'AUDIT_HASH');
  const calendar = db.prepare('SELECT calendar FROM db1_config').get().calendar;
  assert(report.calendarHash === hash(calendar) && report.decisionEligible === false, 'AUDIT_CALENDAR');
  const age = now.valueOf() - Date.parse(report.as_of);
  const localDate = n => new Date(n + 9 * 3600000).toISOString().slice(0,10);
  assert(age >= 0 && report.as_of <= utc(now) &&
    localDate(now.valueOf()) === localDate(Date.parse(report.as_of)), 'AUDIT_STALE');
  assert.deepEqual(Object.keys(report.symbols).sort(), codes, 'AUDIT_SYMBOLS');
  return report.symbols;
}

function blockedDays(db, ticker, now, audit) {
  const row = audit[ticker];
  if (!row) return [];
  const query = db.prepare(`SELECT id,start,end,available,written,confirmed,ohlcv FROM (
    SELECT *,row_number() OVER (PARTITION BY start ORDER BY available DESC,rowid DESC) rn
    FROM db1_bars WHERE symbol=? AND interval='1m' AND origin='receipt' AND basis='unadjusted'
    AND start>='2026-12-23' AND end<=available AND available<=written AND written<=?
    AND written<substr(start,1,10)||'T15:00:00.000000+00:00')
    WHERE rn=1 ORDER BY start`);
  const snapshot = query.all(ticker, utc(now)).map(r => Object.values(r));
  assert.equal(hash(JSON.stringify(snapshot)), row.forwardHash, 'AUDIT_INPUT_CHANGED');
  const blocked = [];
  let mismatches = 0, compared = 0;
  for (const [day, item] of Object.entries(row.overlap)) {
    assert(row.days[day] && day >= '2026-09-11' && Number.isSafeInteger(item.mismatches) &&
      item.mismatches >= 0 && item.mismatches <= item.compared, 'AUDIT_SCOPE');
    compared += item.compared;
    mismatches += item.mismatches;
    if (day >= '2026-12-23' && item.mismatches) blocked.push(day);
  }
  assert(compared === row.compared && mismatches === row.mismatches, 'AUDIT_TOTAL');
  return blocked;
}

// DB1 timestamps must round-trip exactly, including calendar dates and six
// fractional digits. Backfill can arrive after the session but never after export.
export function canonicalTime(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}\+00:00$/.test(value)) return false;
  const date = new Date(value);
  return Number.isFinite(date.valueOf()) && date.toISOString().slice(0,23) === value.slice(0,23);
}

// Match tools/watch_prices.py:append, including raw KIS zero-volume records
// and daily exclusions. A normalized candle is not evidence for itself.
function developmentReceipt(row, receipt, ticker, interval, date, minute) {
  const natural = JSON.stringify([ticker,interval,row.start,row.end,'unadjusted']);
  assert(receipt && receipt.natural_key === natural && receipt.seen === row.available &&
    receipt.published === null && receipt.available === row.available && receipt.revision === row.revision &&
    typeof receipt.body === 'string' && hash(receipt.body) === receipt.hash &&
    hash('['+JSON.stringify(natural)+','+receipt.body+','+JSON.stringify(row.available)+']') === row.revision &&
    hash(JSON.stringify(['kis',row.revision])) === row.id, 'DEVELOPMENT_RECEIPT');
  const raw = JSON.parse(receipt.body);
  let values;
  if (interval === '1m') {
    const label = String(Math.floor(minute/60)).padStart(2,'0') + String(minute%60).padStart(2,'0') + '00';
    assert(Array.isArray(raw) && raw.length === 6 && raw[0] === label, 'DEVELOPMENT_LABEL');
    values = raw.slice(1);
  } else {
    assert(raw?.stck_bsop_date === date.replaceAll('-',''), 'DEVELOPMENT_DATE');
    if (!['00','05'].includes(raw.flng_cls_code) || raw.prtt_rate !== '0.00' ||
        raw.mod_yn !== 'N' || raw.revl_issu_reas !== '') {
      assert(row.confirmed === 0, 'DEVELOPMENT_ADJUSTMENT');
      return;
    }
    values = [raw.stck_oprc,raw.stck_hgpr,raw.stck_lwpr,raw.stck_clpr,raw.acml_vol];
  }
  const positive = values.every(v => (typeof v === 'number' || typeof v === 'string') &&
    /^\d+(?:\.0+)?$/.test(v) && Number.isSafeInteger(Number(v)) && Number(v)>0);
  assert(row.confirmed === Number(positive), 'DEVELOPMENT_CONFIRMED');
  if (!positive) return;
  const [open,high,low,close,volume] = values.map(v => String(Number(v)));
  assert(row.ohlcv === JSON.stringify({close,high,low,open,volume}), 'DEVELOPMENT_OHLCV');
}

// Date selection occurs in SQLite before decoding any OHLCV. KRX opens at/after 00:00 UTC.
export function bars(db, ticker, interval, first, last, now = new Date(), zeros, calendar) {
  assert(codes.includes(ticker) && ['1d', '1m'].includes(interval));
  assert([first, last].every((d) => /^\d{4}-\d\d-\d\d$/.test(d)) && first <= last);
  assert(
    (first >= (interval === '1m' ? start : '2024-02-01') && last <= cutoff(ticker)) ||
      first >= (interval === '1m' ? '2026-12-23' : '2026-12-22'),
    'SEALED_OR_SEEN_RANGE',
  );
  const blocked = interval === '1m' && first >= '2026-12-23'
    ? blockedDays(db, ticker, now, latestAudit(db, now)) : [];
  return readBars(db, ticker, interval, first, last, now, zeros, blocked, calendar);
}

function readBars(db, ticker, interval, first, last, now, zeros, blocked, calendar) {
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
  const rawById = (zeros || calendar) && db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='db1_raw'").get()
    ? db.prepare("SELECT * FROM db1_raw WHERE id=? AND origin='receipt' AND source='kis'") : null;
  if (calendar) assert(rawById, 'DEVELOPMENT_RECEIPT');
  const extra = calendar ? ',b.end,b.id,b.available,b.written,b.ties,b.revision' : rawById ? ',b.end,b.id,b.available' : '';
  const query = db.prepare(`SELECT b.start,b.ohlcv,b.confirmed${extra} FROM (
    SELECT *,row_number() OVER (PARTITION BY start ORDER BY available DESC,rowid DESC) AS rn
    ${calendar ? ',count(*) OVER (PARTITION BY start,available) AS ties' : ''}
    FROM db1_bars WHERE symbol=? AND interval=? AND origin='receipt' AND basis='unadjusted'
    AND start>=? AND start<? ${timely}
    ${blocked.length ? 'AND substr(start,1,10) NOT IN (SELECT value FROM json_each(?))' : ''}) b ${proof} WHERE rn=1 ORDER BY b.start`);
  const asOf = now.toISOString().replace('Z', '000+00:00');
  const params = [ticker, interval, first, last + 'T23:59:59'];
  if (forward) params.push(asOf);
  if (blocked.length) params.push(JSON.stringify(blocked));
  if (certify) params.push(asOf);
  for (const row of query.iterate(...params)) {
    const date = row.start.slice(0, 10);
    const minute = hhmm(row.start.slice(11, 16)) + 540;
    let original;
    if (calendar) {
      const session = calendar.get(date);
      const daily = interval === '1d';
      assert(session && row.ties === 1 && canonicalTime(row.available) && canonicalTime(row.written) &&
        row.available <= row.written && row.written <= asOf && minute >= hhmm(session.open) &&
        (daily ? minute === hhmm(session.open) : minute <= hhmm(session.close)-11) &&
        /^\d{4}-\d\d-\d\dT\d\d:[0-5]\d:00\.000000\+00:00$/.test(row.start) &&
        row.end === utc(new Date(Date.parse(row.start) + 60000 * (daily ? hhmm(session.close)-minute : 1))) &&
        row.end <= row.available && (row.confirmed === 0 ? row.ohlcv === null : row.confirmed === 1 && row.ohlcv),
        'DEVELOPMENT_BAR');
      original = rawById.get(row.id);
      developmentReceipt(row,original,ticker,interval,date,minute);
    }
    if (!row.confirmed || !row.ohlcv) {
      // A rejected bar is not itself proof of zero volume. Check the winning raw KIS receipt.
      if (rawById && row.confirmed === 0 && interval === '1m') {
        const receipt = original ?? rawById.get(row.id);
        const key = JSON.stringify([ticker, interval, row.start, row.end, 'unadjusted']);
        if (receipt && receipt.natural_key === key && receipt.seen === row.available &&
            receipt.available === row.available && Date.parse(row.end) - Date.parse(row.start) === 60000 &&
            createHash('sha256').update(receipt.body).digest('hex') === receipt.hash) {
          const item = JSON.parse(receipt.body);
          const label = String(Math.floor(minute / 60)).padStart(2, '0') + String(minute % 60).padStart(2, '0') + '00';
          if (Array.isArray(item) && item.length === 6 && item[0] === label && item[5] === 0 &&
              item.slice(1, 5).every(v => Number.isSafeInteger(v) && v > 0))
            zeros.set(date + '/' + minute, { ticker, date, minute, source: 'kis', wholeMinute: true, volume: 0 });
        }
      }
      continue;
    }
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

// Both V2 archives must refer to the same verified watch calendar. No price query here.
export function verifiedCalendar(db) {
  const rows = db.prepare('SELECT calendar,revision,sandbox FROM db1_config').all();
  assert(rows.length === 1 && rows[0].sandbox === 'archive' &&
    hash(rows[0].calendar) === rows[0].revision, 'ARCHIVE_CONFIG');
  const cfg = JSON.parse(rows[0].calendar);
  assert(typeof cfg.source === 'string' && cfg.source.startsWith('KRX') &&
    Array.isArray(cfg.sessions) && cfg.sessions.length <= 5000, 'ARCHIVE_CALENDAR');
  return cfg;
}

export function sessionRange(cfg, first, last) {
  const sessions = cfg.sessions.filter(s => first <= s.date && s.date <= last);
  assert(sessions[0]?.date === first && sessions.at(-1).date === last, 'CALENDAR_RANGE');
  for (const [i, {date, open, close, sequence}] of sessions.entries()) {
    assert(/^\d{4}-\d\d-\d\d$/.test(date) && new Date(date).toISOString().startsWith(date) &&
      ![0,6].includes(new Date(date).getUTCDay()) &&
      [open,close].every(t => /^(?:09|1[0-9]):[0-5]\d$/.test(t)) &&
      hhmm(close) - hhmm(open) > 10 && Number.isSafeInteger(sequence) && sequence >= 0 &&
      (!i || (date > sessions[i-1].date && sequence === sessions[i-1].sequence + 1)), 'CALENDAR_SESSION');
  }
  return sessions;
}

export function ingest(file, mode, now = new Date(), evidence) {
  assert(['development', 'development-v2', 'forward'].includes(mode), 'HOLDOUT_LOCKED');
  const v2 = mode === 'development-v2';
  const today = new Date(now.valueOf() + 9 * 3600000).toISOString();
  // Only the database moves with DB1. The audit files stay next to the original path.
  const db = new DatabaseSync(locate(file), { readOnly: true });
  try {
    db.exec('BEGIN');
    const cfg = v2 ? verifiedCalendar(db) : JSON.parse(db.prepare('SELECT calendar FROM db1_config').get().calendar);
    if (v2) assert(!cfg.research_only, 'ARCHIVE_SCOPE');
    assert(cfg.minute_research === 1 && cfg.watch_prices === 1);
    assert.deepEqual(cfg.symbols, codes);
    const dailyStart = v2 ? start : '2024-02-01';
    assert(cfg.coverage.from <= dailyStart && cfg.coverage.to >= (v2 ? '2026-07-10' : today.slice(0, 10)), 'CALENDAR_COVERAGE');
    const audit = mode === 'forward' ? latestAudit(db, now, file) : null;
    const sets = {},
      coverage = {};
    const hash = createHash('sha256');
    for (const code of codes) {
      const last = cutoff(code);
      const dev = v2 ? sessionRange(cfg, start, last) : cfg.sessions.filter((s) => s.date >= start && s.date <= last);
      const history = v2 ? [] : cfg.sessions.filter((s) => s.date >= '2024-02-01' && s.date < start);
      const future =
        mode === 'forward'
          ? cfg.sessions.filter((s) => s.date >= '2026-12-23' && s.date + 'T' + s.close < today.slice(0, 16))
          : [];
      const calendar = v2 ? new Map(dev.map(s => [s.date,s])) : undefined;
      const day = bars(db, code, '1d', dailyStart, last, now, undefined, calendar);
      const zeros = new Map();
      const minute = bars(db, code, '1m', start, last, now, zeros, calendar);
      const source = (ticker, date, at) => evidence?.(ticker, date, at) ?? zeros.get(date + '/' + at);
      const quarantined = mode === 'forward' ? blockedDays(db, code, now, audit) : [];
      if (future.length) {
        for (const [d, v] of readBars(db, code, '1m', '2026-12-23', future.at(-1).date, now, zeros, quarantined)) minute.set(d, v);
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
          const gapsByMinute = gapsFor(code, date, sessionStartMinute, continuousLast, bs, source);
          const missing = gapsByMinute.length;
          if (missing || !priorCompleteClose) gaps.push({ date, missing, noPrior: !priorCompleteClose, minutes: gapsByMinute });
          assert(bs.every((b) => b.minute >= sessionStartMinute && b.minute <= continuousLast));
          return { date, sessionStartMinute, continuousLast, priorCompleteClose, bars: bs, missing, gaps: gapsByMinute };
        });
      }
      const daily = history.map(({ date }, i) => {
        const b = day.get(date)?.[0];
        if (!b) missingDaily.push(date);
        return { date, ...b, priorCompleteClose: i ? day.get(history[i - 1].date)?.[0].close : null };
      });
      const learn = rows(dev, history.at(-1)?.date),
        forward = rows(future, '2026-12-22');
      const anchored = (days) =>
        days.length > 0 &&
        days.every((d) => d.priorCompleteClose && d.bars.length && d.bars.at(-1).minute === d.continuousLast);
      const developmentComplete = v2 ? learn.length > 61 && learn.slice(61).every(usable) : anchored(learn.slice(61));
      sets[code] = { learn, forward, daily };
      hash.update(code).update(JSON.stringify(sets[code]));
      coverage[code] = {
        complete: mode === 'forward' ? anchored(forward) : developmentComplete,
        developmentComplete,
        quarantined,
        warmupGaps: gaps.filter((g) => g.date <= learn[60]?.date),
        gaps,
        missingDaily,
        expected: learn.length,
        forward: forward.length,
        missingMinutes: (mode === 'forward' ? forward : learn).reduce((a, b) => a + b.missing, 0),
      };
    }
    return { sets, coverage, digest: hash.digest('hex'), ...(v2 ? { calendar: cfg } : {}) };
  } finally {
    db.close();
  }
}
