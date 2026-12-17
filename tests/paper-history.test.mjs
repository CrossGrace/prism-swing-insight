import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {createServer} from 'node:net';
import {mkdtempSync,readFileSync,writeFileSync,rmSync,statSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {execFileSync} from 'node:child_process';
import {historicalTrial} from '../tools/paper_history.mjs';
import {paperDecision} from '../server/paper-decision.mjs';

// Disposable archive-shaped data only. No system, server, or model clock changes.
function sample(t, lane='archive') {
  const root = mkdtempSync(join(tmpdir(),'history-test-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const source = join(root,'source');
  execFileSync('python3',['-IB','-c',`
import sys,os
from pathlib import Path
sys.path.insert(0, os.getcwd())
from mi_service.store import connect, instant, digest, encode
with connect(Path(sys.argv[1]),write=True,init=sys.argv[2]) as db, db:
    if sys.argv[2]=='archive':
        for day, inserted in [('2026-12-01','2026-12-01T08:39:59+09:00'),
                              ('2026-12-03','2026-12-03T08:40:00.000001+09:00')]:
            at=instant(day+'T08:39:00+09:00')
            payload=dict(phase='preopen',sections=[dict(id='company',summary='offline sample',
                 sources=[dict(url='https://example.invalid/item',publishedAt=at)]),dict(id='sector',summary='',sources=[])])
            key=['KR.010060',day,'daily','DAILY',digest(day),'reconstructed']
            db.execute('INSERT INTO stock VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
              (digest(['stock',key,'partial',payload]),*key,'partial',at,at,instant(inserted),encode(payload)))
`,source,lane],{timeout:4000,stdio:'ignore'});
  const snapshot = join(source,'mi.sqlite3');
  const sha256 = createHash('sha256').update(readFileSync(snapshot)).digest('hex');
  return {snapshot,sha256,directory:join(root,'ledger'),transport:'wire'};
}

test('ten pinned days through real HTTP handler, accepted partial and prior report only',async t=>{
  const options = sample(t);
  const first = await historicalTrial(options);
  assert.equal(first.eligible,3);
  assert.equal(first.blindEligible,0);
  assert.deepEqual(first.rows.map(r=>r.date.slice(-2)),['01','02','03','04','07','08','09','10','11','14']);
  assert.equal(first.rows[0].asOf,'2026-11-30T23:40:00.000000Z');
  assert.ok(first.rows.every(r=>!r.pit && !r.blindEligible && r.action===null && r.returnPct===null));
  assert.equal(first.rows[2].reason,'MI_FUTURE');
  assert.deepEqual(first.rows[3].coverage.lastKnown,['tickerReport']);
  assert.equal(first.rows.at(-1).reason,'MI_NO_TICKER_EVIDENCE');
  assert.deepEqual(first.rows[1].coverage.lastKnown,['tickerReport']);
  const file = join(options.directory,'2026-12-01.json');
  const {request} = JSON.parse(readFileSync(file));
  assert.equal(request.mode,'historical-paper');
  assert.equal(request.evidence[0].quality,'partial');
  assert.equal(request.evidence[0].origin,'reconstructed');
  assert.equal(statSync(file).mode & 0o777,0o600);
  assert.ok(!JSON.stringify(first).includes('offline sample'));
  assert.equal(createHash('sha256').update(readFileSync(options.snapshot)).digest('hex'),options.sha256);
  assert.deepEqual(await historicalTrial(options),first);
  let calls=0;
  await assert.rejects(historicalTrial(options,{manifestHash:first.manifestHash,maxCalls:3,decide(){calls++;}}),
    /UNREVIEWED_MANIFEST/);
  assert.equal(calls,0);
  request.evidence[0].facts[0].summary='altered';
  writeFileSync(file,JSON.stringify({row:first.rows[0],request}));
  await assert.rejects(historicalTrial(options),/CHECKPOINT_CONFLICT/);
});

test('changed hash, pending WAL, fixture lane and unreviewed snapshots cannot be consumed',async t=>{
  const bad = sample(t);
  await assert.rejects(historicalTrial({...bad,sha256:'f'.repeat(64)}),/READER_UNAVAILABLE/);
  assert.equal(existsSync(join(bad.directory,'manifest.json')),false);
  const dirty = sample(t);
  writeFileSync(dirty.snapshot+'-wal','pending');
  await assert.rejects(historicalTrial(dirty),/READER_UNAVAILABLE/);
  await assert.rejects(historicalTrial(sample(t,'fixture')),/READER_UNAVAILABLE/);
});

test('a historical date cannot enter current paper dispatch',async()=>{
  await assert.rejects(paperDecision({enabled:true,asOf:'2026-12-01T08:40:00+09:00',policy:'test',
    contextMode:'cumulative-v1',maxAgeMs:1800000,store:assert.fail,decide:assert.fail},'010060','2026-12-01'),
    /PAPER_WINDOW/);
});

test('isolated TCP, reviewed request limit, exact restart and changed opinion rejection',async t=>{
  const socket = createServer();
  try { await new Promise((ok,fail)=>socket.once('error',fail).listen(0,'127.0.0.1',ok)); }
  catch (e) {if (e.code==='EPERM') return t.skip('sandbox denied loopback'); throw e;}
  await new Promise(resolve=>socket.close(resolve));
  const opts = {...sample(t),transport:'tcp'};
  const report = await historicalTrial(opts);
  assert.equal(report.eligible,3);
  let calls=0;
  const approval={manifestHash:report.manifestHash,maxCalls:3,decide:async request=>{
    calls++;
    assert.equal(request.mode,'historical-paper');
    return {action:'WAIT',company:'offline',market:'offline',sector:'offline',rationale:'offline',
      evidence_ids:[request.coverage.anchor]};
  }};
  await assert.rejects(historicalTrial(opts,{...approval,maxCalls:1}),/UNREVIEWED_MANIFEST/);
  const result = await historicalTrial(opts,approval);
  assert.equal(result.rows.filter(r=>r.action==='WAIT').length,3);
  assert.deepEqual(await historicalTrial(opts,approval),result);
  assert.equal(calls,3);
  const file=join(opts.directory,'2026-12-01.opinion');
  const saved=JSON.parse(readFileSync(file));
  saved.record.opinion.action='ALLOW';
  writeFileSync(file,JSON.stringify(saved));
  await assert.rejects(historicalTrial(opts,approval),/INVALID_SAVED_OPINION/);
  assert.equal(calls,3);
});
