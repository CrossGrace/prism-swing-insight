import {test} from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {readFile} from 'node:fs/promises';
import {runInNewContext} from 'node:vm';
import {attachEvidence,parseJournal,supplement} from '../server/handlers/pipelines.mjs';
import {createLocalDashboardServer} from '../server/local-dashboard.mjs';

const base = Date.parse('2026-12-21T08:52:00+09:00');
const events = {start:'7d4958e842da4a758f6c1cdc7b36dcc5',finish:'39f53479d3a045ac8e11786248231fbf',
  fail:'d9b373ed55a64feb8242e02dbe79a49c', duplicate:'be02cf6855d2428ba40df7e9d022f03d'};
function row(unit, event, seconds=0) {
  const name='prism-'+unit+'.service';
  return {__REALTIME_TIMESTAMP:String((base+seconds*1000)*1000),
    ...(events[event] ? {USER_UNIT:name,_SYSTEMD_USER_UNIT:'init.scope',MESSAGE_ID:events[event]}
      : {_SYSTEMD_USER_UNIT:name,MESSAGE:event})};
}

test('interleaved jobs, multiple attempts and incomplete starts stay separate',()=>{
  const rows=parseJournal([row('oci-r4-report','start'),row('oci-r3-report','start'),
    row('oci-r4-report','2026-12-21 MISSING'),row('oci-r4-report','finish',4),
    row('oci-r3-report','Main process exited, code=exited, status=1/FAILURE'),
    row('oci-r3-report','fail',5),row('oci-r3-report','duplicate',5),row('oci-r3-report','start',60)]);
  assert.equal(rows.r3.length,2);
  assert.equal(rows.r3[0].exit,1);
  assert.equal(rows.r3[0].state,'fail');
  assert.equal(rows.r3[1].state,'unknown');
  assert.equal(rows.r4[0].process,'ok');
  assert.equal(rows.r4[0].state,'warn');
  assert.deepEqual(rows.r4[0].notes,['MISSING']);
});

test('allowlist preserves actionable details and drops secrets, foreign units and arbitrary JSON',()=>{
  const records = [];
  for (const [unit,message] of [
    ['watch@sync','{"status":"PARTIAL","symbol":"010060","minute":{"gaps":71},"secret":"private"}'],
    ['watch@preopen','{"status":"HOLD","checks":{"verified":false,"secret":false}}'],
    ['agent-reference-collect','2026-12-21 macro inserted 1'],
    ['agent-reference-verify',"2026-12-21 GLOBAL items 2 missing ['events']"],
    ['agent-reference-refresh','2026-12-21 collect FAILED ValueError'],
    ['watch@backup','BACKUP_VERIFIED 20261221-163001'],
    ['pointb-hourly','FileNotFoundError: /home/private/plan.json'],
    ['swing-archive','{"status":"<script>private</script>"}'],
    ['foreign','private']]) {
    records.push(row(unit,'start'),row(unit,message),row(unit,'token=secret'),row(unit,'finish',4));
  }
  const d=parseJournal(records);
  const output=JSON.stringify(d);
  assert.doesNotMatch(output,/secret|private|foreign|script|home|token/);
  for(const mark of ['events','ValueError','71개','복원 검증','파일 없음','verified','저장 1건']) assert.ok(output.includes(mark));
  assert.equal(d.collect[0].state,'fail');
  assert.equal(d.sync[0].state,'warn');
});

test('a later retry cannot replace missing evidence in an earlier invocation',()=>{
  const run={at:'2026-12-21T10:01:00',end:'2026-12-21T10:01:04',notes:[],state:'fail'};
  const file={date:'2026-12-21',status:'FAILED',error:'FileNotFoundError',
    start:'2026-12-21T01:01:01.000Z',end:'2026-12-21T02:01:03.000Z'};
  attachEvidence(run,file);
  assert.deepEqual(run.notes,[]);
  attachEvidence(run,{...file,end:'2026-12-21T01:01:03.000Z'});
  assert.deepEqual(run.notes,['FAILED','FileNotFoundError']);
});
test('supplement projects only recognised scheduler fields and numeric workflow counters',()=>{
  const at='2026-12-21T12:05:00';
  const s=supplement({at,tasks:{collect:{state:'Ready',code:1,next:'private',token:'secret'}},
    cloud:[null,{at,result:'success',id:42,bars:123,sessions:4,private:true},{at,result:'secret',id:43}]});
  assert.equal(s.cloud.length,1);
  assert.equal(s.cloud[0].bars,123);
  assert.equal(s.tasks.collect.code,1);
  assert.doesNotMatch(JSON.stringify(s),/secret|private/);
  assert.equal(supplement({at:'invalid'}),null);
});
test('dashboard has a read-only, opt-in endpoint with no path or unit parameters',async t=>{
  const prior=process.env.PRISM_PIPELINE_ROOT;
  delete process.env.PRISM_PIPELINE_ROOT;
  const server=createLocalDashboardServer().listen(0,'127.0.0.1');
  t.after(()=>{server.close();if(prior!==undefined)process.env.PRISM_PIPELINE_ROOT=prior;});
  await once(server,'listening');
  const root='http://127.0.0.1:'+server.address().port;
  const url=root+'/api/gui/v1/pipelines';
  assert.equal((await fetch(url)).status,503);
  assert.equal((await fetch(url+'?unit=foreign')).status,400);
  assert.equal((await fetch(url,{method:'POST'})).status,405);
  assert.match(await (await fetch(root)).text(),/href="\/gui\/pipelines.html"/);
  assert.equal((await fetch(root+'/gui/pipelines.html')).status,200);
});
test('day view distinguishes unobserved slots, future schedules and successful retries',async()=>{
  const page=await readFile(new URL('../dashboard/swing/gui/pipelines.html',import.meta.url),'utf8');
  const js=page.split('<script>')[1].split('</script>')[0].split("$('mode').textContent")[0];
  const result=runInNewContext(js+`
    data={at:'2026-12-21T12:50:00',jobs:{hourly:{runs:[{at:'2026-12-21T12:01:00',state:'ok',notes:[]}]}}};
    day='2026-12-21';
    [summarize('hourly').state,summarize('verify').state,summarize('backup').state];
  `);
  assert.deepEqual(Array.from(result),['warn','unknown','wait']);
});

test('a stale Windows export cannot announce a one-off reservation', async()=>{
  const page=await readFile(new URL('../dashboard/swing/gui/pipelines.html',import.meta.url),'utf8');
  const js=page.split('<script>')[1].split('</script>')[0].split("$('mode').textContent")[0];
  assert.equal(runInNewContext(js+`
    day='2026-12-21';data={at:day+'T18:00:00',jobs:{},extra:{at:day+'T14:00:00',
      tasks:{penny:{state:'Ready',next:'2026-12-22T08:58:45'}}}};
    summarize('penny').state;
  `),'unknown');
});
