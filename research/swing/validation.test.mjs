import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { spawnSync } from 'node:child_process';
import { bars, codes, ingest } from './archive.mjs';
import { readPatternV2 } from './patterns.mjs';
import { extractV2 } from './validation.mjs';
import { prepare } from './evaluation-input.mjs';

const sha = b => createHash('sha256').update(b).digest('hex');
const json = JSON.stringify;
const targets = ['000660','009830','012330'];
const dates = Array.from({length:366}, (_,i) => new Date(Date.UTC(2025,11,22+i)))
  .filter(d => ![0,6].includes(d.getUTCDay())).map(d => d.toISOString().slice(0,10))
  .filter(d => !['2026-05-25','2026-06-03','2026-07-17'].includes(d));
const sessions = dates.map((date,i) => ({date,open:'09:00',close:'10:11',sequence:i+1}));
const schema = readFileSync(new URL('../../mi_service/dbv1/schema.sql', import.meta.url),'utf8');
let serial = 0;

function fixture(t, full = false) {
  const files = {};
  function create(slot, symbols, options) {
    const file = files[slot+'File'] = 'file:w3-' + ++serial + '?mode=memory&cache=shared';
    const db = new DatabaseSync(file);
    t.after(() => db.close());
    db.exec(schema);
    const cfg = json({source:'KRX.fixture',sessions,symbols,coverage:{from:'2024-02-01',to:'2027-01-30'},...options});
    db.prepare("INSERT INTO db1_config VALUES(?,?,'archive')").run(cfg,sha(cfg));
    return db;
  }
  const primary = create('primary',codes,{minute_research:1,watch_prices:1});
  const index = create('kospi',['INDEX.KOSPI']);
  const research = create('research',targets,{minute_research:1,watch_prices:1,research_only:1});
  const receipts = create('receipts',[]);
  receipts.exec(`CREATE TABLE onboard_minutes(ticker,day,expected,received,no_trade,auction,labels_hash);
    CREATE TABLE daily_bars(ticker,day,payload,origin,decision_eligible);
    CREATE TABLE market_pages(key TEXT PRIMARY KEY,payload,hash,received)`);
  const wire = primary.prepare("INSERT INTO db1_raw VALUES(?,'kis',?,?,?,?,NULL,?,?,'receipt')");
  const insert = primary.prepare("INSERT INTO db1_bars VALUES(?,?,?,?,?,'unadjusted',?,?,?,?,'receipt',?)");
  const stock = json({close:'99',high:'100',low:'90',open:'98',volume:'4'});
  for (const code of codes) {
    for (const d of ['2025-12-19',...dates]) {
      const utc = i => new Date(Date.parse(d)+i*60000).toISOString().replace('Z','000+00:00');
      const seen = utc(71);
      const poison = d<'2025-12-22' || d>(code==='005930'?'2026-07-08':'2026-07-10');
      function put(interval,start,end,body,zero = false) {
        const natural = json([code,interval,start,end,'unadjusted']);
        const revision = sha(json([natural,body,seen])), id = sha(json(['kis',revision]));
        wire.run(id,natural,revision,sha(json(body)),json(body),seen,seen);
        insert.run(id,code,interval,start,end,revision,poison?'INVALID':zero?null:stock,zero?0:1,seen,seen);
      }
      put('1d',utc(0),seen,{acml_vol:'4',flng_cls_code:'05',mod_yn:'N',prtt_rate:'0.00',revl_issu_reas:'',
        stck_bsop_date:d.replaceAll('-',''),stck_clpr:'99',stck_hgpr:'100',stck_lwpr:'90',stck_oprc:'98'});
      for (let i=0; i<(full && !poison ? 61 : 1); i++) {
        const label = i === 60 ? '100000' : '09'+String(i).padStart(2,'0')+'00';
        put('1m',utc(i),utc(i+1),[label,98,100,90,99,i===1?0:4],i===1);
      }
    }
  }
  const putIndex = (d,n,seen=d+'T01:11:00.000000+00:00',written=seen) => {
    const start = d+'T00:00:00.000000+00:00', end = d+'T01:11:00.000000+00:00';
    const natural = json(['INDEX.KOSPI','1d',start,end,'index_reported']);
    const body = json({close:n,high:n,low:n,open:n,volume:10});
    const id = sha(json(['kis',natural,'1',sha(body),'live']));
    index.prepare("INSERT INTO db1_raw VALUES(?,'kis',?,'1',?,?,NULL,?,?,'live')")
      .run(id,natural,sha(body),body,seen,seen);
    index.prepare("INSERT INTO db1_bars VALUES(?,'INDEX.KOSPI','1d',?,?,'index_reported','1',?,1,?,'live',?)")
      .run(id,start,end,body,seen,written);
  };
  const opts = {stage:'development',now:new Date('2026-12-23'),...files};
  return {opts,putIndex,primary,index,research,receipts};
}

test('only the registered development window is read, with the previous verifiable index vintage', t => {
  const {opts,putIndex} = fixture(t);
  putIndex(dates[0],100);
  putIndex(dates[0],101,'2025-12-22T23:33:00.000001+00:00');
  putIndex(dates[1],102,'2025-12-23T16:33:00.000000+00:00','2025-12-23T23:33:01.000000+00:00');
  putIndex('2026-07-10',103);
  const out = extractV2({...opts,get researchFile(){assert.fail('early read');}});
  assert.equal(out.decisionEligible,false);
  assert.deepEqual(out.kospi,{[dates[0]]:100});
  assert.equal(out.sets['005930'].learn.at(-1).date,'2026-07-08');
  assert.equal(out.sets['005850'].learn.at(-1).date,'2026-07-10');
  assert.equal(out.sets['005850'].learn[0].priorCompleteClose,undefined);
  assert.equal(out.inputHash,sha(out.input));
  const child = spawnSync('python',['-B','-m','tools.pointb_patterns','--v2'],{input:out.input,maxBuffer:8000000});
  assert.equal(child.status,0,child.stderr.toString());
  const rows = readPatternV2(child.stdout,out.input,sha(child.stdout));
  assert(rows.length && rows.every(r => r.date >= dates[61]));
});

test('there is no holdout, ad hoc range or premature validation switch', t => {
  const {opts} = fixture(t);
  for (const stage of ['holdout','forward','validation',2,3]) {
    assert.throws(() => extractV2({...opts,stage,get researchFile(){assert.fail('early read');}}),/LOCKED/);
    assert.throws(() => ingest('unused',stage==='forward'?'validation':stage),/LOCKED/);
  }
});

// A process-local double at the module boundary only. No unlock switch in the reader.
async function simulatedClaim(t) {
  const source = `let token = null;
    export function bindValidation(claim, snapshot) { claim.bound = [snapshot.inputHash,snapshot.digest]; }
    export function issue(inputHash) { return token = {inputHash}; }
    export function consumeClaim(claim,development) {
      if (claim !== token || claim.inputHash !== development.inputHash) return false;
      token = null;
      return true;
    }`;
  const url = new URL('./fixture-test-lock.mjs',import.meta.url).href;
  const hooks = registerHooks({
    load(name,context,next) {
      if (name === url) return {shortCircuit:true,format:'module',source};
      return next(name,context);
    },
    resolve(specifier,context,next) {
      if (specifier === url || specifier === './evaluation-lock.mjs') return {shortCircuit:true,url};
      return next(specifier,context);
    },
  });
  t.after(() => hooks.deregister());
  return {...await import(url), ...await import('./validation.mjs?test-double')};
}

function researchRows(research,receipts) {
  const insert = research.prepare("INSERT INTO db1_bars VALUES(?,?,'1m',?,?,'unadjusted',?,?,?,?,'receipt',?)");
  const wire = research.prepare("INSERT INTO db1_raw VALUES(?,'kis',?,?,?,?,NULL,?,?,'receipt')");
  const daily = receipts.prepare("INSERT INTO daily_bars VALUES(?,?,?,'reconstructed',0)");
  const marker = receipts.prepare('INSERT INTO onboard_minutes VALUES(?,?,?,?,?,?,?)');
  const page = receipts.prepare('INSERT INTO market_pages VALUES(?,?,?,?)');
  const days = dates.filter(d => d >= '2026-05-13');
  for (const code of targets) {
    for (let i=0; i<days.length; i+=90) {
      const batch = days.slice(i,i+90);
      const payload = json(Object.fromEntries(batch.map(d => [d,{
        acml_vol:'150',flng_cls_code:'00',mod_yn:'N',prtt_rate:'0.00',revl_issu_reas:'',
        stck_bsop_date:d.replaceAll('-',''),stck_clpr:'101',stck_hgpr:'110',stck_lwpr:'90',stck_oprc:'100',
      }])));
      page.run(sha(json(['daily',code,batch])),payload,sha(payload),'2026-12-22T21:59:00.000000+00:00');
    }
    for (const date of days) {
      const labels = [];
      for (let i=0;i<61;i++) {
        const label = i === 60 ? '100000' : '09'+String(i).padStart(2,'0')+'00';
        const values = [100,110,90,99,i===1 ? 0 : 2];
        const missing = i===2 && date==='2026-08-11';
        labels.push([label,missing ? null : values]);
        if (missing) continue;
        const utc = j => new Date(Date.parse(date)+j*60000).toISOString().replace('Z','000+00:00');
        const start = utc(i), end = utc(i+1);
        const raw = [label,...values], natural = json([code,'1m',start,end,'unadjusted']);
        const rev = sha(json([natural,raw,end])), id = sha(json(['kis',rev]));
        wire.run(id,natural,rev,sha(json(raw)),json(raw),end,end);
        const bar = json({close:'99',high:'110',low:'90',open:'100',volume:'2'});
        insert.run(id,code,start,end,rev,i===1?null:bar,i===1?0:1,end,end);
      }
      daily.run(code,date,json({close:101,high:110,low:90,open:100,volume:150}));
      marker.run(code,date,61,date==='2026-08-11'?59:60,1,101,sha(json([code,date,101,labels])));
    }
  }
}

test('validation consumes one matching claim before opening separate research archives', async t => {
  const {opts,research,receipts,putIndex} = fixture(t);
  const {issue,extractV2} = await simulatedClaim(t);
  const development = extractV2(opts);
  const call = claim => extractV2({...opts,stage:'validation',claim});
  assert.throws(() => extractV2({...opts,stage:'validation',claim:issue('stale'),
    get researchFile(){assert.fail('early read');}}),/LOCKED/);
  researchRows(research,receipts);
  putIndex('2026-08-10',300);
  const claim = issue(development.inputHash);
  const out = call(claim);
  assert.deepEqual(claim.bound,[out.inputHash,out.digest]);
  assert.deepEqual(Object.keys(out.sets).sort(),[...codes,...targets].sort());
  assert.deepEqual(out.kospi,{'2026-08-10':300});
  assert.equal(out.through,'2026-12-22');
  assert.deepEqual(out.sets['005850'],development.sets['005850']);
  for (const code of targets) {
    const data = out.sets[code].validation;
    assert.equal(data[0].date,'2026-05-13');
    assert.equal(data[60].date,'2026-08-10');
    assert.equal(data[61].date,'2026-08-11');
    assert.equal(data[61].priorCompleteClose,101);
    assert.equal(data.at(-1).date,out.through);
    assert.equal(out.coverage[code].complete,false);
    assert.deepEqual(data[61].gaps,[{minute:541,reason:'NO_TRADE'},{minute:542,reason:'UNKNOWN'}]);
  }
  assert.throws(() => call(claim),/LOCKED/);
  const child = spawnSync('python',['-B','-m','tools.pointb_patterns','--v2'],{input:out.input,maxBuffer:8000000});
  assert.equal(child.status,0,child.stderr.toString());
  const rows = readPatternV2(child.stdout,out.input,sha(child.stdout));
  assert(rows.length && rows.every(r => targets.includes(r.ticker) && r.date >= '2026-08-11'));

  const next = () => call(issue(development.inputHash));
  receipts.exec("UPDATE onboard_minutes SET labels_hash='changed' WHERE day='2026-05-13'");
  assert.throws(next,/MINUTE_RECEIPT_CHANGED/);
  research.exec("UPDATE db1_raw SET body='[]' WHERE rowid=1");
  assert.throws(next,/RESEARCH_RECEIPT/);
  receipts.exec("UPDATE daily_bars SET payload='{}' WHERE day='2026-05-13'");
  assert.throws(next,/RESEARCH_CLOSE/);
  research.exec("UPDATE db1_config SET revision='changed'");
  assert.throws(next,/ARCHIVE_CONFIG/);
});

test('unverified index and malformed watch calendar are rejected', t => {
  const {opts,primary,putIndex,index} = fixture(t);
  putIndex(dates[5],100);
  index.exec(`UPDATE db1_bars SET ohlcv=json_set(ohlcv,'$.close',98)`);
  assert.throws(() => extractV2(opts),/INDEX_RECEIPT/);
  index.exec("UPDATE db1_raw SET source='other'");
  assert.throws(() => extractV2(opts),/INDEX_RECEIPT/);
  const cfg = JSON.parse(primary.prepare('SELECT calendar FROM db1_config').get().calendar);
  cfg.sessions[3].date = cfg.sessions[2].date;
  primary.prepare('UPDATE db1_config SET calendar=?,revision=?').run(json(cfg),sha(json(cfg)));
  assert.throws(() => extractV2(opts),/CALENDAR_SESSION/);
});

test('a development bar ending outside its permitted session cannot enter scoring', t => {
  const {opts,primary} = fixture(t);
  primary.exec("UPDATE db1_bars SET end='2026-08-11T00:01:00.000000+00:00' WHERE start LIKE '2026-07-08%'");
  assert.throws(() => extractV2(opts),/DEVELOPMENT_BAR/);
});

test('duplicate development revisions and failed integrity checks block scoring', t => {
  const {opts,primary} = fixture(t);
  primary.exec('PRAGMA foreign_keys=OFF');
  primary.exec(`INSERT INTO db1_bars
    SELECT 'duplicate',symbol,interval,start,end,basis,revision,ohlcv,confirmed,available,origin,written
    FROM db1_bars WHERE symbol='005850' AND start LIKE '2026-07-08%' LIMIT 1`);
  assert.throws(() => extractV2(opts),/DEVELOPMENT_BAR/);
});

test('real W5 module rejects an empty claim after a complete synthetic development export', t => {
  const {opts,putIndex} = fixture(t,true);
  for (const day of dates) putIndex(day,100);
  const dev = extractV2(opts);
  assert.deepEqual(dev.sets['005930'].learn[1].gaps,[{minute:541,reason:'NO_TRADE'}]);
  const result = spawnSync('python',['-B','-m','tools.pointb_patterns','--v2'],{input:dev.input,maxBuffer:8000000});
  assert.equal(result.status,0,result.stderr.toString());
  assert.equal(prepare(dev,{scores:result.stdout,scoreHash:sha(result.stdout)}).status,'READY');
  assert.throws(() => extractV2({...opts,stage:'validation',claim:{},
    get researchFile(){assert.fail('early read');},
    get receiptsFile(){assert.fail('early read');}}),/VALIDATION_LOCKED/);
});

test('development requires the winning original and canonical timestamps for both daily and minute bars', t => {
  for (const interval of ['1m','1d']) {
    const match = `symbol='005850' AND start LIKE '2026-05-12%' AND interval='${interval}'`;
    const mutations = [
      `UPDATE db1_bars SET id='missing' WHERE ${match}`,
      `UPDATE db1_raw SET hash='invalid' WHERE id IN (SELECT id FROM db1_bars WHERE ${match})`,
      `UPDATE db1_raw SET body='{}' WHERE id IN (SELECT id FROM db1_bars WHERE ${match})`,
      `UPDATE db1_bars SET revision='invalid' WHERE ${match}`,
      `UPDATE db1_bars SET ohlcv=json_set(ohlcv,'$.close','95') WHERE ${match}`,
      `UPDATE db1_bars SET available='2999', written='2999' WHERE ${match}`,
      `UPDATE db1_bars SET written='2026-02-31T22:00:00.000000+00:00' WHERE ${match}`,
      `UPDATE db1_bars SET written='2999-01-01T00:00:00.000000+00:00' WHERE ${match}`,
    ];
    for (const sql of mutations) {
      const {primary,opts} = fixture(t);
      primary.exec('PRAGMA foreign_keys=OFF');
      primary.exec(sql);
      assert.throws(() => extractV2(opts),/DEVELOPMENT_/,sql);
    }
  }
});

test('an archive without db1_raw is refused only on the verified v2 path', t => {
  const {primary,opts} = fixture(t);
  primary.exec('ALTER TABLE db1_raw RENAME TO absent_receipts');
  assert.throws(() => extractV2(opts), /DEVELOPMENT_RECEIPT/);
  const legacy = bars(primary,'005850','1m','2026-05-12','2026-05-12');
  assert.equal(legacy.get('2026-05-12')[0].close,99);
});

test('validation rejects future, impossible or published receipts and corrupted daily provenance',async t => {
  const {opts,research,receipts} = fixture(t);
  const {issue,extractV2} = await simulatedClaim(t);
  const dev = extractV2(opts);
  researchRows(research,receipts);
  const run = () => extractV2({...opts,stage:'validation',claim:issue(dev.inputHash)});
  const match = "symbol='000660' AND start LIKE '2026-08-11%'";
  const invalid = ['2999-01-01T00:00:00.000000+00:00','2026-11-31T00:00:00.000000+00:00',
    '2026-12-23T00:00:00.000001+00:00','2026-05-01T00:00:00.000000+00:00'];
  for (const time of invalid) {
    research.prepare('UPDATE db1_bars SET written=? WHERE '+match).run(time);
    assert.throws(run,/RESEARCH_RECEIPT/,time);
  }
  research.exec('UPDATE db1_bars SET written=end WHERE '+match);
  research.exec('UPDATE db1_raw SET published=seen WHERE id IN (SELECT id FROM db1_bars WHERE '+match+')');
  assert.throws(run,/RESEARCH_RECEIPT/);
  research.exec('UPDATE db1_raw SET published=NULL');
  for (const time of invalid) {
    receipts.prepare('UPDATE market_pages SET received=? WHERE rowid=1').run(time);
    assert.throws(run,/RESEARCH_DAILY/,time);
  }
  receipts.exec("UPDATE market_pages SET received='2026-12-22T20:00:00+00:00' WHERE rowid=1");
  receipts.exec("UPDATE daily_bars SET payload=json_set(payload,'$.volume',151) WHERE rowid=1");
  assert.throws(run,/RESEARCH_CLOSE/);
  const original = receipts.prepare('SELECT payload FROM market_pages WHERE rowid=1').get().payload;
  for (const patch of [{stck_bsop_date:'20261131'},{mod_yn:'Y'},{stck_hgpr:'89'}]) {
    const data = JSON.parse(original);
    Object.assign(data['2026-05-13'],patch);
    receipts.prepare('UPDATE market_pages SET payload=?,hash=? WHERE rowid=1').run(json(data),sha(json(data)));
    assert.throws(run,/RESEARCH_DAILY/);
  }
  receipts.exec("UPDATE market_pages SET hash='invalid' WHERE rowid=1");
  assert.throws(run,/RESEARCH_DAILY_PAGE/);
  receipts.exec("UPDATE market_pages SET key='unmatched' WHERE rowid=1");
  assert.throws(run,/RESEARCH_DAILY_PAGE/);
});
