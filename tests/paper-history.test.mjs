import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtemp,mkdir,rm,symlink,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {historicalRows,priceSession} from '../tools/paper_history.mjs';
import {replayR4,replayS1} from '../tools/oci_r4.mjs';

const tool=fileURLToPath(new URL('../tools/paper_history.mjs',import.meta.url));
const answer={action:'WAIT',risk:'LOW',entryFactor:1,spacingFactor:1,weights:[35,25,10,10,10,10,0],
  targetFactors:[1,1,1],rationale:'private reason',warning:'private warning',evidence_ids:['PRICE'],links:[]};
const bar=(minute,price)=>({minute,open:price,high:price,low:price,close:price,volume:50});
const session={date:'2026-12-18',bars:[bar(542,170000),bar(599,170000),bar(919,175000)],ids:['PRICE'],
  sessionStartMinute:540,continuousLast:919,priorCompleteClose:200000,answer,thread:'private',
  signals:[{status:'OK',at:600,close:170000,methods:{pattern:[5,'BASE'],rebound:[7,'EDGE']},text:'private'},
    {at:660,status:'MISSING'}]};

test('redacted inputs replay the original marked policies with the real gaps',()=>{
  const row=priceSession(session,answer);
  assert.equal(row.gaps,377);
  assert.equal(row.bars[0].minute,542);
  assert.doesNotMatch(JSON.stringify(row),/private|thread|prompt/);
  for(const replay of [replayR4,rows=>replayS1('005930',rows)]) {
    const original=replay([session]),projected=replay([row]);
    assert.ok(original.events.length);
    assert.deepEqual(original.events,projected.events);
    assert.equal(original.net,projected.net);
  }
  assert.throws(()=>priceSession({...session,bars:session.bars.slice(0,-1)},answer));
  assert.throws(()=>priceSession({...session,bars:[...session.bars,bar(930,200000)]},answer));
  assert.throws(()=>priceSession(session,{...answer,evidence_ids:['PRICE','FRED']}));
});

test('foreign, changed or symlinked histories fail closed with no private paths or JSON output',async t=>{
  const root=await mkdtemp(join(tmpdir(),'paper-history-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const env={PRISM_PAPER_HISTORY_ROOT:root};
  const dir=join(root,'prism-r4-review-20261221');
  await mkdir(dir);
  const path=join(dir,'010060.json');
  await writeFile(path,JSON.stringify([session]));
  await symlink(path,join(dir,'005930.json'));
  for(const ticker of ['010060','005930','005850','../../x','constructor','toString',null])
    await assert.rejects(historicalRows(ticker,env),/^Error: UNVERIFIED_PAPER_HISTORY$/);
  const child=spawnSync(process.execPath,['--no-warnings',tool,'010060'],{encoding:'utf8',env});
  assert.equal(child.status,1);
  assert.equal(child.stdout,'');
  assert.equal(child.stderr.trim(),'UNVERIFIED_PAPER_HISTORY');
});

// Opt in only on a workstation with the previously published reference inputs.
test('frozen comparisons match all fills and retain the original decision models',
  {skip:!process.env.PRISM_PAPER_HISTORY_ROOT},async()=>{
    for(const [ticker,n,model,effort,count,gaps,net] of [
      ['010060',66,'gpt-6-luna','max',74,71,44.87522],
      ['005850',66,'gpt-6-luna','max',14,255,-11.00281875],
      ['005930',111,'gpt-6.3-astra','low',59,151,15.0937195],
    ]) {
      const child=spawnSync(process.execPath,['--no-warnings',tool,ticker],{maxBuffer:8000000,encoding:'utf8'});
      assert.equal(child.status,0);
      const {rows,decisionModel}=JSON.parse(child.stdout);
      assert.deepEqual(decisionModel,{model,effort,revision:0});
      assert.equal(rows.length,n);
      assert.equal(rows.at(-1).date,'2026-12-18');
      assert.equal(rows.reduce((total,d)=>total+d.gaps,0),gaps);
      assert.ok(rows.every(d=>d.answer.rationale==='[redacted]' && d.answer.warning==='[redacted]'));
      const result=ticker==='005930'?replayS1(ticker,rows):replayR4(rows);
      assert.equal(result.events.length,count);
      assert.equal(result.account.shares,0);
      assert.ok(Math.abs(result.net-net)<1e-10);
    }
  });
