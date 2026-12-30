import {test} from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {readFile} from 'node:fs/promises';
import {dayTable,jobs,parseJournal,parseShow,schedule} from '../server/handlers/pipelines.mjs';
import {createLocalDashboardServer} from '../server/local-dashboard.mjs';

const at = text => Date.parse(text+'+09:00');
const ids = {start:'7d4958e842da4a758f6c1cdc7b36dcc5',done:'39f53479d3a045ac8e11786248231fbf',
  fail:'d9b373ed55a64feb8242e02dbe79a49c',exit:'98e322203f7a4ed290d09fe03c09fe15',skipped:'0e4284a0caca4bfc81c0bb6786972673'};
const texts = {start:'Starting x',done:'Finished x',fail:'Failed with result',skipped:'Skipped'};
// line('oci-r5','2026-12-28T08:20:00','start') is the user manager, any other text is the job itself.
function line(job,time,what) {
  const unit='prism-'+job+'.service', id=ids[what.split(' ')[0]];
  return {__REALTIME_TIMESTAMP:String(at(time)*1000),MESSAGE:what.startsWith('exit') ?
      'Main process exited, code=exited, status='+what.split(' ')[1]+'/FAILURE' : texts[what] ?? what,
    ...(id ? {USER_UNIT:unit,_SYSTEMD_USER_UNIT:'init.scope',MESSAGE_ID:id} : {_SYSTEMD_USER_UNIT:unit})};
}
const timer = (job,calendars,more={}) => {
  const all={Id:'prism-'+job.replace('@sync','-sync')+'.timer',Unit:'prism-'+job+'.service',LoadState:'loaded',ActiveState:'active',
    UnitFileState:'enabled',ActiveEnterTimestamp:'@'+at('2026-12-20T00:00:00')/1000,...more};
  return [...calendars.map(c=>'TimersCalendar={ OnCalendar='+c+' Asia/Seoul ; next_elapse=(null) }'),
    ...Object.entries(all).map(([k,v])=>k+'='+v)].join('\n');
};
const monday = {day:'2026-12-28',previous:'2026-12-24',next:'2026-12-29',open:true};
const holiday = {day:'2026-12-25',previous:'2026-12-24',next:'2026-12-28',open:false};
const weekdays = time => 'Mon..Fri *-*-* '+time+':00';
function table({timers=[],lines=[],services='',cal=monday,now='2026-12-28T10:00:00',watched}) {
  const body=dayTable({timers:parseShow(timers.join('\n\n')),services:parseShow(services),runs:parseJournal(lines),
    cal,since:at('2026-12-20T00:00:00'),now:at(now),watched});
  return {body,job:Object.fromEntries(body.groups.flatMap(g=>g.jobs).map(j=>[j.id,j]))};
}

test('every known job has a sentence, a money sentence and its own link; absent ones say so',()=>{
  const {body,job}=table({timers:jobs.filter(j=>!j.windows).map(j=>timer(j.unit.slice(6,-8),[weekdays('08:20')]))});
  assert.equal(Object.keys(job).length,jobs.length);
  assert.ok(!body.groups.some(g=>g.name==='이름 없는 작업'));
  for (const j of jobs) assert.ok(j.name && /다\.$/.test(j.purpose) && /[다오]\.$/.test(j.impact),j.id);
  assert.deepEqual(jobs.filter(j=>j.order).map(j=>j.id),['live']);
  assert.equal(table({}).job.r5.state,'absent');
  assert.equal(table({}).job.collect.windows,true);
});

test('an installed job without a sentence is shown as unnamed, a disabled one is not',()=>{
  const {body}=table({timers:[timer('swing-new',['*-*-* 17:48:00'],{ActiveEnterTimestamp:'@'+at('2026-12-28T09:00:00')/1000}),timer('swing-old',['*-*-* 17:48:00'],{ActiveState:'inactive',UnitFileState:'disabled'}),
    timer('oci-live',[weekdays('08:51')],{ActiveState:'inactive',UnitFileState:'disabled'})]});
  const unnamed=body.groups.find(g=>g.name==='이름 없는 작업').jobs;
  assert.deepEqual(unnamed.map(j=>[j.unit,j.state,j.next]),[['swing-new','never','2026-12-28T17:48:00']]);
  const live=body.groups.flatMap(g=>g.jobs).find(j=>j.id==='live');
  assert.deepEqual([live.state,live.order],['warn',true]);
});

test('schedules come from the timers and unreadable ones stay unknown',()=>{
  const read=calendars=>schedule({TimersCalendar:calendars.map(c=>'{ OnCalendar='+c+' Asia/Seoul ; next_elapse=(null) }')});
  assert.equal(read([weekdays('16:40'),weekdays('09..16:04'),weekdays('07:30')]).label,'평일 07:30 · 09:04~16:04 매시간 · 16:40');
  assert.equal(read(['*-*-* 08:35:20']).label,'매일 08:35');
  assert.equal(read(['Sat *-*-* 10:00:00']).label,'토 10:00');
  assert.equal(read(['*-*-* *:00/5:15']).every,'5분마다');
  assert.equal(read(['Mon..Fri *-*-* 08..23:*:00']).every,'1분마다');
  assert.equal(read(['*-01-01 00:00:00']),null);
  assert.equal(schedule({TimersMonotonic:['{ OnUnitActiveUSec=30s ; next_elapse=0 }']}).every,'30초마다');
});

test('the morning jobs of a stock that left go once they are off, and its price row is no longer expected',()=>{
  const plans=(state,watched)=>table({watched,timers:['005850','005930'].map(code=>
    timer('paper-morning@'+code,[weekdays('08:12')],code==='005930'?{ActiveState:state,UnitFileState:state==='active'?'enabled':'disabled'}:{}))}).job;
  const two=['005850','010060'];
  assert.equal(plans('inactive').samsungPlan.state,'off');
  assert.ok(plans('active',two).samsungPlan);
  assert.equal(plans('inactive',two).samsungPlan,undefined);
  assert.equal(plans('inactive',two).samsungCover,undefined);
  assert.ok(plans('inactive',two).slPlan);
  const row=(symbol,gapDays={})=>JSON.stringify({symbol,status:'PARTIAL',daily:{expected:'2026-12-24',through:'2026-12-24',gaps:[],sma121:100,closeVerified:true},
    minute:{through:'2026-12-24',gapDays}});
  const sync=(rows,watched)=>{ const {job}=table({watched,now:'2026-12-28T10:30:00',timers:[timer('watch@sync',[weekdays('09..16:04')])],
    lines:['start',...rows,'done'].map(text=>line('watch@sync','2026-12-28T10:04:00',text))}); return [job.sync.state,job.sync.reason]; };
  const rows=[row('005850'),row('010060')];
  assert.deepEqual(sync(rows,two),['ok',null]);
  assert.match(sync(rows)[1],/확인하지 못했습니다/);
  // A run from before that day still names it, and a hole of the others is still told.
  assert.deepEqual(sync([...rows,row('005930',{'2026-12-24':5})],two),['ok',null]);
  assert.equal(sync([row('005850',{'2026-12-24':5}),row('010060')],two)[0],'warn');
  // A later stock counts from the day it is on the watchlist.
  assert.deepEqual(sync([...rows,row('010120')],[...two,'010120']),['ok',null]);
  assert.match(sync([...rows,row('010120',{'2026-12-24':5})],[...two,'010120'])[1],/LS ELECTRIC 12\/24 5분/);
  assert.match(sync(rows,[...two,'010120'])[1],/확인하지 못했습니다/);
});

test('only a new hole in the minute bars is a warning; old ones are named and today is still open',()=>{
  // The price rows of the real job, with made-up holes. {day: minutes that KIS did not return}
  const row=(symbol,gapDays={},daily={},expected='2026-12-24')=>JSON.stringify({symbol,status:'PARTIAL',phase:'CLOSED',
    daily:{expected,through:expected,gaps:[],sma121:100,close:77777,closeVerified:true,...daily},minute:{through:expected,gapDays}});
  const run=(time,rows)=>[line('watch@sync',time,'start'),...rows.map(r=>line('watch@sync',time,r)),line('watch@sync',time,'done')];
  const sync=(rows,now='2026-12-28T10:30:00',time='2026-12-28T10:04:00',more=[])=>{
    const {body,job}=table({timers:[timer('watch@sync',[weekdays('09..16:04')])],lines:[...run(time,rows),...more],now});
    assert.doesNotMatch(JSON.stringify(body),/77777|gapDays/);
    return [job.sync.state,job.sync.reason];
  };
  const rest=[row('005850'),row('005930')], known='예전 분봉의 빈칸 OCI홀딩스 2일은 다시 받을 수 없습니다.';
  const old={'2026-11-06':29,'2026-12-21':1};
  assert.deepEqual(sync([row('010060'),...rest]),['ok',null]);
  assert.deepEqual(sync([row('010060',old),...rest]),['ok',known]);
  // The last three weekdays up to the last finished session.
  assert.deepEqual(sync([row('010060',{...old,'2026-12-22':3}),...rest]),['warn','최근 분봉에 빈칸이 있습니다. OCI홀딩스 12/22 3분. '+known]);
  assert.deepEqual(sync([row('010060',{'2026-12-28':1}),...rest]),['ok','오늘 분봉의 빈칸은 다음 실행 때 다시 받습니다.']);
  // Anything else that is missing stays a warning, whatever the holes are.
  for (const daily of [{gaps:['2026-09-29']},{sma121:null},{through:'2026-12-23'}])
    assert.deepEqual(sync([row('010060',old,daily),...rest]),['warn','자료 일부가 빠졌습니다. '+known]);
  assert.deepEqual(sync([row('010060',{},{closeVerified:false}),...rest]),['warn','OCI홀딩스 종가를 확인하지 못했습니다.']);
  assert.equal(sync(['{"symbol":"010060","status":"PARTIAL"}',...rest])[0],'warn');
  assert.deepEqual(sync(rest),['ok','분봉의 빈칸이 몇 개인지 확인하지 못했습니다.']);
  // The close of the same day may be late until 17:00.
  const late=['010060','005850','005930'].map(s=>row(s,{},{closeVerified:false},'2026-12-28'));
  assert.deepEqual(sync(late,'2026-12-28T16:59:00','2026-12-28T16:40:00'),['ok','오늘 종가는 시간외 거래가 끝난 뒤 확정합니다.']);
  assert.equal(sync(late,'2026-12-28T17:00:00','2026-12-28T16:40:00')[0],'warn');
  assert.equal(sync(late,'2026-12-28T16:59:00','2026-12-28T16:40:00',[line('watch@sync','2026-12-28T16:40:01','fail')])[0],'fail');
});

test('success, failure and the last answer of a repeated check',()=>{
  const {job}=table({timers:['oci-r5','oci-preflight','oci-report','db1-close','kis-titles'].map(u=>timer(u,[weekdays('08:20')])),lines:[
    line('oci-r5','2026-12-28T08:20:00','start'),line('oci-r5','2026-12-28T08:22:00','2026-12-28 no plan mh'),
    line('oci-r5','2026-12-28T08:22:01','exit 1'),line('oci-r5','2026-12-28T08:22:01','fail'),
    line('oci-preflight','2026-12-28T08:46:00','start'),line('oci-preflight','2026-12-28T08:47:00','2026-12-28 NO_GO'),
    line('oci-preflight','2026-12-28T08:51:00','2026-12-28 GO'),line('oci-preflight','2026-12-28T08:51:00','done'),
    line('db1-close','2026-12-28T08:20:00','start'),line('db1-close','2026-12-28T08:20:02','2026-12-24 PRESENT'),
    line('db1-close','2026-12-28T08:20:02','DB1_CLOSE_FAILED CLOSE_PRICE_MISMATCH'),line('db1-close','2026-12-28T08:20:02','fail'),
    line('kis-titles','2026-12-28T08:33:00','start'),line('kis-titles','2026-12-28T08:33:05','exit 7'),line('kis-titles','2026-12-28T08:33:05','fail')]});
  assert.deepEqual([job.r5.state,job.r5.end],['fail','2026-12-28T08:22:01']);
  assert.match(job.r5.reason,/계획을 만들지 못했습니다/);
  assert.equal(job.preflight.state,'ok');
  assert.equal(job.db1close.state,'warn');
  assert.deepEqual([job.titles.state,job.titles.reason],['fail','오류로 끝났습니다. 종료 코드는 7입니다.']);
});

test('a job that did not start is not reported by its older success, and a new job is not late',()=>{
  const lines=[line('oci-r5','2026-12-24T08:20:00','start'),line('oci-r5','2026-12-24T08:23:00','done')];
  const timers=[timer('oci-r5',[weekdays('08:20')]),timer('oci-flows',[weekdays('08:20')],{ActiveEnterTimestamp:'@'+at('2026-12-28T09:30:00')/1000})];
  const late=table({timers,lines}).job;
  assert.deepEqual([late.r5.state,late.r5.reason],['warn','12-28 08:20에 시작한 기록이 없습니다.']);
  assert.equal(late.flows.state,'never');
  assert.equal(late.collect.state,'warn');      // started by Windows, whose own schedule is not visible here
  assert.equal(table({timers,lines,now:'2026-12-28T08:21:00'}).job.r5.state,'ok');
  assert.equal(table({timers,lines,cal:null}).job.r5.state,'ok');     // an unknown trading day proves nothing
});

test('a collection without optional parts is a warning that names them',()=>{
  const job='agent-reference-refresh', run=text=>table({lines:[line(job,'2026-12-28T08:10:00','start'),
    line(job,'2026-12-28T08:14:00',text),line(job,'2026-12-28T08:14:00',text.includes('FAILED')?'fail':'done')]}).job.collect;
  const told=text=>[run(text).state,run(text).reason];
  assert.deepEqual(told('2026-12-28 collect PARTIAL  GLOBAL/domestic'),
    ['warn','자료 한 가지(국내 경제 요약)가 빠졌습니다. 매매에는 영향이 없습니다.']);
  assert.deepEqual(told('2026-12-28 collect PARTIAL  GLOBAL/domestic GLOBAL/events'),
    ['warn','자료 두 가지(주요 일정, 국내 경제 요약)가 빠졌습니다. 매매에는 영향이 없습니다.']);
  assert.deepEqual(told('2026-12-28 collect FAILED REFERENCE_PARTIAL KR.010060/company'),['fail','오류로 끝났습니다.']);
  assert.deepEqual(told('2026-12-28 collect COLLECTED '),['ok',null]);
});

test('a check that names absent parts is a warning, not a success',()=>{
  const job='agent-reference-verify', run=text=>table({lines:[line(job,'2026-12-28T08:35:00','start'),
    line(job,'2026-12-28T08:35:05',text),line(job,'2026-12-28T08:35:05','done')]}).job.verify;
  for (const missing of ['GLOBAL/domestic','GLOBAL/domestic FRED','KR.010060/company']) {
    const got=run('2026-12-28 verify PARTIAL  '+missing);
    assert.deepEqual([got.state,got.reason],['warn','자료 일부가 빠졌습니다.']);
  }
  assert.equal(run('2026-12-28 verify VERIFIED ').state,'ok');
});

test('a closed day rests: no warning, the last real result and the next trading day',()=>{
  const lines=[line('oci-r5','2026-12-24T08:20:00','start'),line('oci-r5','2026-12-24T08:23:00','2026-12-24 ALLOW'),
    line('oci-r5','2026-12-24T08:23:00','done'),line('oci-r5','2026-12-25T08:20:00','start'),line('oci-r5','2026-12-25T08:20:00','done')];
  const timers=[timer('oci-r5',[weekdays('08:20')]),timer('oci-feed',[weekdays('08:45')])];
  for (const [cal,now] of [[holiday,'2026-12-25T10:00:00'],[{...holiday,day:'2026-12-26'},'2026-12-26T10:00:00']]) {
    const {body,job}=table({timers,lines,cal,now});
    assert.equal(body.open,false);
    assert.deepEqual([job.r5.state,job.r5.at,job.r5.next,job.r5.rests],['ok','2026-12-24T08:20:00','2026-12-28T08:20:00',true]);
    assert.deepEqual([job.collect.next,job.collect.rests],['2026-12-28T08:10:00',true]);
  }
  // A failure on a closed day is still a failure.
  assert.equal(table({timers,lines:[...lines,line('oci-r5','2026-12-25T08:20:00','fail')],cal:holiday,now:'2026-12-25T10:00:00'}).job.r5.state,'fail');
  assert.equal(table({cal:null,now:'2026-12-25T10:00:00'}).body.open,null);
});

test('running now, an end that nobody recorded and a refused version',()=>{
  const started=[line('oci-live','2026-12-28T08:51:00','start'),{...line('oci-live','2026-12-28T08:51:00','done'),MESSAGE:'Started x'}];
  const timers=[timer('oci-live',[weekdays('08:51')]),timer('oci-feed',[weekdays('08:45')])];
  const state=(active,exit='')=>'Id=prism-oci-live.service\nActiveState='+active+'\nResult=success\nExecMainStatus=0\n'+
    'ExecMainStartTimestamp=@'+at('2026-12-28T08:51:00')/1000+'\nExecMainExitTimestamp='+exit;
  const live=services=>table({timers,lines:started,services}).job.live;
  assert.deepEqual([live(state('active')).state,live(state('active')).end],['running',null]);
  assert.equal(live(state('inactive','@'+at('2026-12-28T09:30:00')/1000)).state,'ok');
  assert.match(live('').reason,/끝난 기록이 없습니다/);
  // The state of the last run is known even when its journal lines are gone.
  assert.equal(table({timers,services:state('failed').replace('success','watchdog')}).job.live.state,'fail');
  const refused=table({timers,lines:[line('oci-feed','2026-12-28T08:45:00','start'),line('oci-feed','2026-12-28T08:45:00','skipped')]});
  assert.match(refused.job.feed.reason,/승인한 것과 달라/);
});

test('the recorder of every weekday waits on a closed day and works on a trading day',()=>{
  const seen=(cal,now)=>{
    const day=now.slice(0,10), started=at(day+'T08:47:00');
    return table({cal,now,timers:[timer('db1-feed',[weekdays('08:47')])],lines:[line('db1-feed',day+'T08:47:00','start')],
      services:'Id=prism-db1-feed.service\nActiveState=active\nResult=success\nExecMainStatus=0\nExecMainStartTimestamp=@'+started/1000+'\nExecMainExitTimestamp='}).job;
  };
  const closed=seen(holiday,'2026-12-25T10:00:00');
  assert.deepEqual([closed.dbfeed.state,closed.dbfeed.idle,closed.feed.idle],['running',true,false]);
  assert.equal(seen(monday,'2026-12-28T10:00:00').dbfeed.idle,false);
});

test('raw output, paths and unknown words never leave the server',()=>{
  const lines=[];
  for (const [job,text] of [['oci-r5','token=secret'],['kis-titles','FileNotFoundError: /home/private/plan.json'],
    ['watch@preopen','{"status":"HOLD","checks":{"secret":false}}'],['swing-archive','{"status":"<script>private</script>"}'],
    ['oci-preflight','2026-12-28 SECRET_WORD'],['foreign','private']])
    lines.push(line(job,'2026-12-28T08:55:00','start'),line(job,'2026-12-28T08:55:01',text),line(job,'2026-12-28T08:55:02','done'));
  // A job that prints the manager's own words does not become a lifecycle record.
  lines.push({...line('oci-r5','2026-12-28T08:55:01','Failed with result'),MESSAGE_ID:ids.fail});
  const {body,job}=table({lines,timers:[timer('watch@preopen',[weekdays('08:55')]),timer('oci-r5',[weekdays('08:55')])]});
  assert.doesNotMatch(JSON.stringify(body),/secret|private|script|\/home|SECRET/);
  assert.equal(job.final.state,'warn');
  assert.equal(job.r5.state,'ok');
});

test('the health page links to jobs that exist',async()=>{
  const health=await readFile(new URL('../dashboard/swing/gui/health.mjs',import.meta.url),'utf8');
  const targets=health.match(/const pipeline=[\s\S]*?;\n/)[0].match(/:'(\w+)'|\|\|'(\w+)'/g).map(s=>s.match(/\w+/)[0]);
  assert.equal(targets.length,8);
  for (const id of targets) assert.ok(jobs.some(j=>j.id===id),id);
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

test('the policy comparison that waits for minute bars is no failure, and a real one stays a failure',()=>{
  const lab=(rows,code=6,end='fail')=>table({timers:[timer('policy-lab',[weekdays('17:48')])],now:'2026-12-28T18:10:00',lines:[
    line('policy-lab','2026-12-28T17:48:00','start'),line('policy-lab','2026-12-28T17:48:20',JSON.stringify(rows)),
    ...(code ? [line('policy-lab','2026-12-28T17:48:21','exit '+code)] : []),line('policy-lab','2026-12-28T17:48:21',end)]}).job.lab;
  const row=(status,reason=null)=>({ticker:'010060',status,through:'2026-12-24',waiting:status==='WAITING'?'2026-12-28':null,reason,added:0,revised:0});
  const wait=lab([row('OK'),row('WAITING')]);
  assert.deepEqual([wait.state,wait.reason,wait.runs[0].state],['wait','분봉이 모자라 멈췄습니다. 다음 실행에서 이어 계산합니다.','wait']);
  for(const bad of [lab([row('WAITING'),row('FAILED','ValueError')]),lab([row('WAITING','ValueError')]),lab([row('FAILED','ValueError')]),lab([]),
    lab({error:'저장 또는 재계산에 필요한 자료를 확인하십시오.',code:6}),lab([row('WAITING')],1)]) assert.equal(bad.state,'fail');
  assert.equal(lab([row('OK')],0,'done').state,'ok');
});

test('a failed copy stays a failure while the next attempt is awaited',()=>{
  const at1652=at('2026-12-28T16:52:00')/1000, job=sub=>table({timers:[timer('offsite-backup',['*-*-* 16:52:00'])],now:'2026-12-28T17:00:00',
    lines:[line('offsite-backup','2026-12-28T16:52:00','start'),line('offsite-backup','2026-12-28T16:52:06','exit 1'),line('offsite-backup','2026-12-28T16:52:06','fail')],
    services:'Id=prism-offsite-backup.service\nActiveState=activating\nSubState='+sub+'\nResult=exit-code\nExecMainStatus=1\nExecMainStartTimestamp=@'+
      at1652+'\nExecMainExitTimestamp=@'+(at1652+6)}).job.offsite;
  assert.deepEqual([job('auto-restart').state,job('auto-restart').reason],['fail','오류로 끝났습니다. 종료 코드는 1입니다. 잠시 뒤 스스로 다시 합니다.']);
});

test('a recorder that started with the PC covers its later clock time, and one that ended before does not',()=>{
  const state=(end,now='2026-12-28T17:00:00')=>table({timers:[timer('db1-feed',[weekdays('08:47')])],now,
    lines:[line('db1-feed','2026-12-28T07:10:00','start'),line('db1-feed',end,'usage')].map(e=>e.MESSAGE==='usage' ?
      {...e,MESSAGE:'Consumed',USER_UNIT:'prism-db1-feed.service',_SYSTEMD_USER_UNIT:'init.scope',MESSAGE_ID:'ae8f7b866b0347b9af31fe1c80b127c0'} : e)}).job.dbfeed.state;
  assert.equal(state('2026-12-28T16:10:00'),'ok');
  assert.equal(state('2026-12-28T07:20:00'),'warn');
});
