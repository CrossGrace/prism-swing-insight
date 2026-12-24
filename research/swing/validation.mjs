// Offline V2 adapter. No default database paths, stage overrides or holdout reader.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { consumeClaim, bindValidation } from './evaluation-lock.mjs';
import { DatabaseSync } from 'node:sqlite';
import { locate } from '../../tools/db1_locate.mjs';
import { canonicalTime, codes, gapsFor, ingest, sessionRange, start, usable, verifiedCalendar } from './archive.mjs';
import { patternV2Input } from './patterns.mjs';

const targets = JSON.parse(readFileSync(new URL('./universe.json',import.meta.url))).symbols
  .filter(s => s.archive === 'research' && s.status === 'pending' && s.roles.join() === 'research')
  .map(s => s.ticker).sort();
const first = '2026-05-13', last = '2026-12-22', developmentEnd = '2026-07-10';
const hash = b => createHash('sha256').update(b).digest('hex');
const digest = item => hash(JSON.stringify(item));
const two = n => String(n).padStart(2,'0');
const minuteOf = t => 60 * Number(t.slice(0,2)) + Number(t.slice(3,5));
const utc = (date, minute) => new Date(Date.parse(date)+(minute-540)*60000)
  .toISOString().replace('Z','000+00:00');

function snapshot(file, read) {
  const db = new DatabaseSync(locate(file),{readOnly:true});
  try {
    db.exec('PRAGMA query_only=ON; BEGIN');
    return read(db);
  } finally {
    db.close();
  }
}

// Form one immutable vintage per observed day. A late correction (even a
// backdated write) cannot alter the index used on the next trading morning.
function priorIndex(file, sessions, asOf) {
  if (!file) return {};
  return snapshot(file, db => {
    const config = verifiedCalendar(db);
    assert(!config.symbols || config.symbols.includes('INDEX.KOSPI'), 'INDEX_SCOPE');
    const query = db.prepare(`SELECT b.*,r.source,r.origin rawOrigin,r.available rawAvailable,
      r.natural_key,r.seen,r.published,r.body,r.hash,r.revision rawRevision
      FROM db1_bars b LEFT JOIN db1_raw r ON b.id=r.id
      WHERE b.symbol='INDEX.KOSPI' AND b.interval='1d' AND b.origin='live'
        AND b.end=? AND b.available<=? AND b.written<=?
      ORDER BY b.available DESC,r.seen DESC LIMIT 2`);
    const result = {};
    for (const [i,{date,open,close}] of sessions.slice(0,-1).entries()) {
      const end = utc(date,minuteOf(close)), cutoff = utc(sessions[i+1].date,513);
      const bound = cutoff < asOf ? cutoff : asOf;
      const [r,other] = query.all(end,bound,bound);
      if (!r || !r.confirmed) continue;
      const natural = JSON.stringify(['INDEX.KOSPI','1d',utc(date,minuteOf(open)),end,'index_reported']);
      assert(!(other && other.available === r.available && other.seen === r.seen) &&
        r.confirmed === 1 && r.basis === 'index_reported' && r.start === utc(date,minuteOf(open)) &&
        r.source === 'kis' && r.rawOrigin === 'live' && r.rawAvailable === r.available &&
        [r.seen,r.available,r.written].every(canonicalTime) && end <= r.seen && r.seen <= r.available &&
        r.available <= r.written && (r.published === null ||
          (canonicalTime(r.published) && end <= r.published && r.published <= r.seen)) &&
        r.natural_key === natural && r.revision === r.rawRevision && hash(r.body) === r.hash &&
        r.id === digest(['kis',natural,r.revision,r.hash,'live']), 'INDEX_RECEIPT');
      const bar = JSON.parse(r.ohlcv), raw = JSON.parse(r.body);
      const [o,h,l,c,v] = ['open','high','low','close','volume'].map(k => {
        assert(/^[0-9]+(\.[0-9]+)?$/.test(bar[k]) && ['number','string'].includes(typeof bar[k]), 'INDEX_VALUE');
        assert(Number(raw[k]) === Number(bar[k]), 'INDEX_RECEIPT');
        return Number(bar[k]);
      });
      assert(l > 0 && l <= Math.min(o,c) && h >= Math.max(o,c) && h < 1e20 &&
        Number.isSafeInteger(v) && v > 0, 'INDEX_VALUE');
      result[date] = c;
    }
    return result;
  });
}

function pack(stage, sets, coverage, kospi) {
  const through = stage === 'development' ? developmentEnd : last;
  const input = patternV2Input({stage,through,sets,kospi});
  const checksum = createHash('sha256');
  for (const k of Object.keys(sets).sort()) checksum.update(k).update(JSON.stringify(sets[k]));
  return {stage,through,sets,coverage,kospi,input,inputHash:hash(input),
    digest:checksum.digest('hex'),decisionEligible:false};
}

// Daily rows are projections. Recover the exact bounded pages written by
// reconstruct.daily and check each projection against the source and auction.
function dailyEvidence(receipts, code, sessions, asOf) {
  const query = receipts.prepare('SELECT payload,hash,received FROM market_pages WHERE key=?');
  const result = new Map();
  for (let i=0; i<sessions.length; i+=90) {
    const batch = sessions.slice(i,i+90);
    const dates = batch.map(s => s.date);
    const page = query.get(digest(['daily',code,dates]));
    assert(page && typeof page.payload === 'string' && hash(page.payload) === page.hash &&
      typeof page.received === 'string', 'RESEARCH_DAILY_PAGE');
    // Python datetime.isoformat() omits fractional digits at exact seconds.
    const received = page.received.replace(/(T\d\d:\d\d:\d\d)\+00:00$/, '$1.000000+00:00');
    const lastSession = batch.at(-1);
    assert(canonicalTime(received) && received <= asOf &&
      received >= utc(lastSession.date,minuteOf(lastSession.close)), 'RESEARCH_DAILY_TIME');
    const data = JSON.parse(page.payload);
    assert(JSON.stringify(data) === page.payload, 'RESEARCH_DAILY_PAGE');
    assert.deepEqual(Object.keys(data), dates, 'RESEARCH_DAILY_RANGE');
    for (const date of dates) {
      const raw = data[date];
      assert(raw?.stck_bsop_date === date.replaceAll('-','') && ['00','05'].includes(raw.flng_cls_code) &&
        raw.prtt_rate === '0.00' && raw.mod_yn === 'N' && raw.revl_issu_reas === '', 'RESEARCH_DAILY_DATE');
      const values = [raw.stck_oprc,raw.stck_hgpr,raw.stck_lwpr,raw.stck_clpr,raw.acml_vol];
      assert(values.every(v => typeof v === 'string' && /^\+?[0-9]{1,18}$/.test(v) &&
        Number.isSafeInteger(Number(v)) && Number(v) > 0), 'RESEARCH_DAILY_VALUES');
      const [open,high,low,close,volume] = values.map(Number);
      assert(low <= Math.min(open,close) && high >= Math.max(open,close), 'RESEARCH_DAILY_VALUES');
      result.set(date,{close,high,low,open,volume});
    }
  }
  return result;
}

// Same winning KIS receipts and daily fingerprint as onboard.minute_receipt.
// Restrict both SQL sides before decoding any payloads.
function validationSets(db, receipts, sessions, asOf) {
  const cfg = verifiedCalendar(db);
  assert(cfg.minute_research === 1 && cfg.watch_prices === 1 && cfg.research_only === 1 &&
    cfg.coverage.from <= first && cfg.coverage.to >= last, 'RESEARCH_ARCHIVE');
  assert.deepEqual(cfg.symbols, targets, 'RESEARCH_SYMBOLS');
  assert.deepEqual(sessionRange(cfg,first,last),sessions,'RESEARCH_CALENDAR');
  const query = db.prepare(`WITH ranked AS (
    SELECT *,row_number() OVER (PARTITION BY end ORDER BY available DESC,rowid DESC) AS rn,
      count(*) OVER (PARTITION BY end,available) AS ties
    FROM db1_bars WHERE symbol=? AND interval='1m' AND origin='receipt'
      AND end>? AND end<=? AND start>=? AND start<?)
    SELECT b.*,r.source,r.seen,r.published,r.body,r.hash,r.natural_key,r.revision rawRevision,r.available rawAvailable
    FROM ranked b LEFT JOIN db1_raw r ON r.id=b.id AND r.origin='receipt'
    WHERE rn=1 ORDER BY end`);
  const markers = receipts.prepare(`SELECT m.*,d.payload,d.origin,d.decision_eligible
    FROM onboard_minutes m LEFT JOIN daily_bars d ON d.ticker=m.ticker AND d.day=m.day
    WHERE m.ticker=? AND m.day BETWEEN ? AND ? ORDER BY m.day`);
  const sets = {}, coverage = {};
  for (const code of targets) {
    const rows = markers.all(code,first,last);
    assert.deepEqual(rows.map(r => r.day), sessions.map(s => s.date), 'RESEARCH_INCOMPLETE');
    const daily = dailyEvidence(receipts,code,sessions,asOf);
    const validation = [], gaps = [];
    let priorCompleteClose;
    for (const [i,{date,open,close}] of sessions.entries()) {
      const sessionStartMinute = minuteOf(open), continuousLast = minuteOf(close)-11;
      const m = rows[i];
      assert(m.origin === 'reconstructed' && m.decision_eligible === 0 &&
        m.payload === JSON.stringify(daily.get(date)) && daily.get(date).close === m.auction,
        'RESEARCH_CLOSE');
      const count = continuousLast-sessionStartMinute+1;
      const labels = Array.from({length:count}, (_,j) => {
        const t = sessionStartMinute+j;
        return [two(Math.floor(t/60))+two(t%60)+'00',null];
      });
      const bars = [], zeros = new Set();
      const from = utc(date,sessionStartMinute), to = utc(date,minuteOf(close));
      for (const r of query.iterate(code,from,to,from,to)) {
        const minute = minuteOf(r.start.slice(11))+540;
        const pair = labels[minute-sessionStartMinute];
        const natural = JSON.stringify([code,'1m',r.start,r.end,'unadjusted']);
        assert(r.ties === 1 && pair && !pair[1] && r.start === utc(date,minute) && r.end === utc(date,minute+1) &&
          r.basis === 'unadjusted' && r.source === 'kis' && r.natural_key === natural &&
          r.end <= r.seen && r.seen === r.available && r.rawAvailable === r.available &&
          r.available <= r.written && r.written <= asOf && r.published === null &&
          canonicalTime(r.seen) && canonicalTime(r.written) &&
          r.rawRevision === r.revision && hash(r.body) === r.hash &&
          hash('['+JSON.stringify(natural)+','+r.body+','+JSON.stringify(r.seen)+']') === r.revision &&
          digest(['kis',r.revision]) === r.id, 'RESEARCH_RECEIPT');
        const raw = JSON.parse(r.body);
        assert(Array.isArray(raw) && raw.length === 6 && raw[0] === pair[0] &&
          raw.slice(1).every(Number.isSafeInteger), 'RESEARCH_LABEL');
        const [,o,h,l,c,v] = raw;
        assert(l > 0 && l <= Math.min(o,c) && Math.max(o,c) <= h && v >= 0, 'RESEARCH_BAR');
        pair[1] = raw.slice(1);
        if (v) {
          assert(r.confirmed === 1 && r.ohlcv === JSON.stringify({
            close:String(c),high:String(h),low:String(l),open:String(o),volume:String(v)}),'RESEARCH_OHLCV');
          bars.push({minute,open:o,high:h,low:l,close:c,volume:v});
        } else {
          assert(r.confirmed === 0 && r.ohlcv === null,'RESEARCH_ZERO');
          zeros.add(minute);
        }
      }
      assert(bars.length && count === m.expected && bars.length === m.received && zeros.size === m.no_trade &&
        m.labels_hash === digest([code,date,m.auction,labels]), 'MINUTE_RECEIPT_CHANGED');
      const missing = gapsFor(code,date,sessionStartMinute,continuousLast,bars,
        (ticker,date,minute) => zeros.has(minute) && {ticker,date,minute,source:'kis',volume:0,wholeMinute:true});
      validation.push({date,sessionStartMinute,continuousLast,priorCompleteClose,bars,missing:missing.length,gaps:missing});
      if (missing.length || !priorCompleteClose)
        gaps.push({date,missing:missing.length,noPrior:!priorCompleteClose,minutes:missing});
      priorCompleteClose = m.auction;
    }
    sets[code] = {validation};
    coverage[code] = {complete:validation.slice(61).every(usable),expected:validation.length,
      gaps,warmupGaps:gaps.filter(g => g.date <= validation[60].date),
      missingMinutes:validation.reduce((s,r) => s + r.missing,0)};
  }
  return {sets,coverage};
}

export function extractV2(options) {
  const {stage} = options;
  const claim = stage === 'validation' && options.claim;
  assert(stage === 'development' || claim, 'RESEARCH_LOCKED');
  assert.deepEqual(codes,['005850','005930','010060']);
  assert.deepEqual(targets,['000660','009830','012330']);
  const now = options.now ?? new Date();
  const asOf = now.toISOString().replace('Z','000+00:00');
  const {sets,coverage,calendar} = ingest(options.primaryFile,'development-v2',now);
  assert(codes.every(k => sets[k].learn.length > 61), 'DEVELOPMENT_WARMUP');
  const {kospiFile} = options;
  const kospi = priorIndex(kospiFile,sessionRange(calendar,start,developmentEnd),asOf);
  const development = pack('development',sets,coverage,kospi);
  if (stage === 'development') return development;

  // W5 owns the one-shot claim issued against the committed candidate and
  // frozen development input. Nothing from the research archive is opened first.
  assert(consumeClaim(claim,development) === true,'VALIDATION_LOCKED');
  const sessions = sessionRange(calendar,first,last);
  assert(sessions[60]?.date === '2026-08-10' && sessions[61]?.date === '2026-08-11','VALIDATION_WARMUP');
  const result = snapshot(options.researchFile,db => snapshot(options.receiptsFile,receipts =>
    validationSets(db,receipts,sessions,asOf)));
  const extra = priorIndex(kospiFile,sessions.filter(s => s.date >= developmentEnd),asOf);
  const snapshotV2 = pack('validation',{...sets,...result.sets},{...coverage,...result.coverage},{...kospi,...extra});
  bindValidation(claim,snapshotV2);
  return snapshotV2;
}
