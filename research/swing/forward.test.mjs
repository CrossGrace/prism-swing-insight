import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { bars, codes, ingest } from './archive.mjs';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

function fixture(file = ':memory:') {
  const db = new DatabaseSync(file);
  db.exec(
    'CREATE TABLE db1_bars(id TEXT PRIMARY KEY,symbol,interval,start,end,available,written,confirmed,ohlcv,origin,basis)',
  );
  const insert = db.prepare("INSERT INTO db1_bars VALUES(?,?,?,?,?,?,?,?,?,'receipt','unadjusted')");
  function add(id, symbol, interval, date, available, price = 100000, written = available, clock = '00:00') {
    const ohlcv = price
      ? JSON.stringify({ open: price, high: price, low: price, close: price, volume: 10 })
      : null;
    insert.run(
      id,
      symbol,
      interval,
      date + 'T' + clock + ':00.000000+00:00',
      date + (interval === '1d' ? 'T06:30' : 'T06:20') + ':00.000000+00:00',
      available,
      written,
      Number(price > 0),
      ohlcv,
    );
  }
  function proofs() {
    db.exec(
      'CREATE TABLE research_closes(bar_id TEXT PRIMARY KEY,symbol,day,price,source_id,received,auction_received,verified)',
    );
  }
  function certify(id, at) {
    db.prepare(
      "INSERT INTO research_closes SELECT id,symbol,substr(start,1,10),CAST(json_extract(ohlcv,'$.close') AS INTEGER),?,available,available,? FROM db1_bars WHERE id=?",
    ).run('a'.repeat(64), at, id);
  }
  return { db, add, proofs, certify };
}
const d = '2026-12-23',
  prior = '2026-12-22',
  k = '010060';
const stamp = (date, hour) => date + 'T' + hour + ':00.000000+00:00';
test('late arrival, late write and later corrections cannot change an earlier forward day', () => {
  const { db, add } = fixture();
  const value = (now) => bars(db, k, '1m', d, d, new Date(now)).get(d)?.[0].close;
  add('1', k, '1m', d, stamp(d, '09:00'));
  add('2', k, '1m', d, stamp(d, '11:00'), 90000);
  add('3', k, '1m', d, stamp(d, '12:00'), 80000, stamp(d, '15:02'));
  add('4', k, '1m', d, stamp('2027-02-09', '10:00'), 70000);
  assert.equal(value(stamp(d, '08:30')), undefined);
  assert.equal(value(stamp(d, '10:20')), 100000);
  assert.equal(value(stamp('2027-02-09', '11:00')), 90000);
  add('5', k, '1m', d, stamp(d, '13:00'), 0);
  assert.equal(value(stamp('2027-02-09', '11:00')), undefined);
  db.close();
});
test('missing, stale, late and wrong-price proof cannot certify a newer close', () => {
  const { db, add, proofs, certify } = fixture();
  const price = () => bars(db, k, '1d', prior, prior, new Date(stamp(d, '10:20'))).get(prior)?.[0].close;
  add('a', k, '1d', prior, stamp(prior, '10:00'));
  assert.equal(price(), undefined);
  proofs();
  certify('a', stamp(prior, '10:30'));
  assert.equal(price(), 100000);
  add('b', k, '1d', prior, stamp(prior, '12:00'), 108000);
  assert.equal(price(), undefined);
  certify('b', stamp(d, '08:40'));
  assert.equal(price(), undefined);
  db.exec(
    "UPDATE research_closes SET price=107000, verified='2026-12-22T13:00:00.000000+00:00' WHERE bar_id='b'",
  );
  assert.equal(price(), undefined);
  db.close();
});
test('an absent day blocks only that ticker, an interior gap is disclosed, prior proofs are required', () => {
  const root = mkdtempSync(join(tmpdir(), 'swing-study-'));
  mkdirSync(join(root,'market'));
  const file = join(root,'market','mi.sqlite3');
  const { db, add, proofs, certify } = fixture(file);
  db.exec('CREATE TABLE db1_config(calendar)');
  const sessions = ['2025-12-19', '2025-12-22', prior, d].map((date) => ({
    date,
    open: '09:00',
    close: '15:30',
  }));
  db.prepare('INSERT INTO db1_config VALUES(?)').run(
    JSON.stringify({
      minute_research: 1,
      watch_prices: 1,
      symbols: codes,
      coverage: { from: '2024-02-01', to: '2027-02-09' },
      sessions,
    }),
  );
  proofs();
  for (const code of codes) {
    add(code, code, '1d', prior, stamp(prior, '10:00'));
    if (code !== '005930') certify(code, stamp(prior, '10:30'));
    if (code !== '005850')
      add(code + 'm', code, '1m', d, stamp(d, '10:00'), 100000, stamp(d, '10:05'), '06:19');
  }
  const hash = s => createHash('sha256').update(s).digest('hex');
  const report = { as_of: stamp(d,'10:10'), decisionEligible:false, symbols:{},
    calendarHash:hash(db.prepare('SELECT calendar FROM db1_config').get().calendar) };
  for (const code of codes) {
    const rows = db.prepare("SELECT id,start,end,available,written,confirmed,ohlcv FROM db1_bars WHERE symbol=? AND interval='1m'").all(code);
    report.symbols[code] = { compared:0, mismatches:0, overlap:{}, forwardHash:hash(JSON.stringify(rows.map(Object.values))) };
  }
  db.close();
  const auditHash = hash(JSON.stringify(report));
  writeFileSync(join(root,'coverage.json'), JSON.stringify({...report,auditHash}), {mode:0o600});
  writeFileSync(join(root,'audit-state.json'), JSON.stringify({as_of:report.as_of,auditHash}), {mode:0o600});
  const { coverage } = ingest(file, 'forward', new Date(stamp(d, '10:20')));
  assert.equal(coverage[k].complete, true);
  assert.equal(coverage[k].missingMinutes, 379);
  assert.equal(coverage['005850'].complete, false);
  assert.equal(coverage['005930'].complete, false);
  assert.equal(coverage[k].developmentComplete, false);
});

import { longDaily } from './study.mjs';
import { R4 } from './core.mjs';
import { trend } from './patterns.mjs';

test('daily exclusion restarts both paths flat with a new warmup, never pooled', () => {
  const history = Array.from({ length: 137 }, (_, i) => ({
    date: new Date(Date.UTC(2025, 0, i + 1)).toISOString().slice(0, 10),
    open: 100000,
    high: 105000,
    low: 88000,
    close: 100000,
    volume: 1000,
    priorCompleteClose: 100000,
  }));
  history[68] = { date: history[68].date };
  history[69].priorCompleteClose = null;
  const study = longDaily(history, R4);
  assert.equal(study.status, 'PARTIAL_DAILY_PROXY');
  assert.deepEqual(study.excluded, [history[68].date]);
  assert.deepEqual(
    study.segments.map((s) => s.sessions),
    [7, 7],
  );
  assert.equal(study.segments[1].from, history[130].date);
  for (const segment of study.segments)
    for (const path of Object.values(segment.paths)) {
      assert.ok(path.price.trades.length);
      assert.ok(path.price.trades.every((t) => t.opened >= segment.from && t.closed <= segment.through));
    }
});
test('missing warmup close suppresses dependent features only until the window advances', () => {
  const days = Array.from({ length: 65 }, () => ({
    continuousLast: 919,
    priorCompleteClose: 100000,
    bars: [{ minute: 919, low: 90000, high: 110000, close: 100000 }],
  }));
  days[41].priorCompleteClose = null;
  assert.equal(trend(days, 61), null);
  assert.equal(trend(days, 62).vol, 20);
});
