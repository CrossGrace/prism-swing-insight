import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {readFile, lstat} from 'node:fs/promises';
import {join} from 'node:path';
import {swingHealth} from './swing-health.mjs';

const execute = promisify(execFile);
const units = {
  slPlan:'paper-morning@005850',samsungPlan:'paper-morning@005930',selected:'selected-paper',
  collect:'agent-reference-refresh', insert:'agent-reference-collect', verify:'agent-reference-verify',
  decision:'agent-reference-decision', final:'watch@preopen', sync:'watch@sync', company:'watch-company',
  archive:'swing-archive', backup:'watch@backup', hourly:'pointb-hourly', r3:'oci-r3-report',
  r4:'oci-r4-report', health:'swing-health', memory:'memory-monitor', penny:'penny-check',
};
const unitName = id => 'prism-' + units[id] + '.service';
const byName = new Map(Object.keys(units).map(id => [unitName(id),id]));
const kst = ms => new Date(ms + 32400000).toISOString().slice(0,19);
const count = n => Number.isSafeInteger(n) && n >= 0 && n <= 1e8;
const results = new Set(('COMPLETE CLOSED PARTIAL FAILED MISSING HOLD PENDING PAPER_CHECKED MARKED '+
  'INTRADAY PREOPEN KEPT AMENDED CHECKED OK COLLECTED VERIFIED ALREADY_SAVED PAPER_READY SKIPPED').split(' '));
const errors = new Set(['FileNotFoundError','ValueError','TimeoutError','PermissionError','ConnectionError',
  'TypeError','KeyError','RuntimeError','HTTPError','JSONDecodeError','OperationalError']);
const note = (run, text) => {
  if (run.notes.length < 15 && !run.notes.includes(text)) run.notes.push(text);
};
function outcome(run, value) {
  if (!results.has(value)) return;
  note(run, value);
  if (value === 'FAILED') run.failed = true;
  if (['HOLD','PARTIAL','PENDING','MISSING'].includes(value)) run.warning = true;
  if (['CLOSED','SKIPPED'].includes(value)) run.skip = true;
}

// Emit only known tokens and counters, never arbitrary stdout, paths or traceback text.
function parseMessage(run, text) {
  const exit = text.match(/Main process exited, code=\w+, status=(\d{1,3})/);
  if (exit) { run.exit = Number(exit[1]); run.failed = true; }
  const err = text.match(/(?:^|FAILED )(\w+Error)(?:$|:)/)?.[1];
  if (errors.has(err)) note(run, err + (err === 'FileNotFoundError' && text.includes('/plan.json') ? ' · 장전 계획 파일 없음' : ''));
  const saved = text.match(/^\d{4}-\d\d-\d\d (macro|company) inserted (\d{1,6})$/);
  if (saved) note(run, (saved[1] === 'macro' ? '거시' : '기업') + ' 저장 ' + saved[2] + '건');
  if (text.includes("missing ['events']")) { run.warning = true; note(run,'글로벌 일정 누락 · events'); }
  if (/^BACKUP_VERIFIED \d{8}-\d{6}$/.test(text)) note(run,'백업 복원 검증 통과');
  if (/^applied \[/.test(text)) note(run,'반영 일자 ' + (text.match(/\d{4}-\d\d-\d\d/g) || []).length + '개');
  outcome(run, text.match(/^(?:\d{4}-\d\d-\d\d )?(?:\w+ )?([A-Z_]+)(?: \w+Error)?$/)?.[1]);
  if (!text.startsWith('{')) return;
  let data;
  try { data = JSON.parse(text); } catch { return; }
  outcome(run, data.status);
  if (['005850','005930','010060'].includes(data.ticker) && results.has(data.status)) {
    const policy=data.ticker==='005930' && data.policy==='s1'?'S1':['r4','r3','base','trial','drop','pattern','flow','rebound'].includes(data.policy)?data.policy:'장전';
    note(run,data.ticker+' · '+policy+' · '+data.status+(data.reason==='NO_PLAN'?' · 장전 판단 없음':''));
  }
  if (/^\d{6}$/.test(String(data.symbol)) && count(data.minute?.gaps)) {
    note(run, String(data.symbol) + ' · 누적 분봉 공백 ' + data.minute.gaps + '개');
    if (data.minute.gaps) run.warning = true;
  }
  for (const key of ['integrity','daily','regular_close','minute','fresh','patterns','collect','verified','paper','inventory','selected','r3']) {
    if (data.checks?.[key] === false) { run.warning = true; note(run,'미통과 · ' + key); }
  }
}

export function parseJournal(lines) {
  const runs = {}, open = {};
  for (const entry of lines) {
    const id = byName.get(entry.USER_UNIT || entry._SYSTEMD_USER_UNIT);
    const ms = Math.floor(Number(entry.__REALTIME_TIMESTAMP) / 1000);
    if (!id || !Number.isSafeInteger(ms) || ms <= 0 || ms > 9e12) continue;
    const at = kst(ms);
    // Lifecycle messages come from the user manager. A new start never completes an older run.
    const event = entry.USER_UNIT && entry._SYSTEMD_USER_UNIT === 'init.scope' ? entry.MESSAGE_ID : '';
    const start = event === '7d4958e842da4a758f6c1cdc7b36dcc5';
    const finish = event === '39f53479d3a045ac8e11786248231fbf';
    const failed = event === 'd9b373ed55a64feb8242e02dbe79a49c' || event === 'be02cf6855d2428ba40df7e9d022f03d';
    if (start) {
      const run = {at,notes:[],state:'unknown'};
      (runs[id] ??= []).push(run);
      open[id] = run;
    }
    const run = open[id];
    if (!run) continue;
    if (typeof entry.MESSAGE === 'string') parseMessage(run,entry.MESSAGE);
    if (failed || finish) {
      run.end = at;
      run.state = failed || run.failed ? 'fail' : run.warning ? 'warn' : run.skip ? 'skip' : 'ok';
      run.process = failed ? 'fail' : 'ok';
      delete open[id];
    }
  }
  return runs;
}

async function command(name,args) {
  const {stdout} = await execute('/usr/bin/'+name, ['--user','--no-pager','-o','json',...args], {
    timeout:3500, maxBuffer:12*1024*1024, env:{LC_ALL:'C',XDG_RUNTIME_DIR:'/run/user/'+process.getuid()},
  });
  return stdout;
}
async function journal(ids, since, limit) {
  const out = await command('journalctl', ['--since',since,'-n',String(limit),
    '--output-fields=USER_UNIT,_SYSTEMD_USER_UNIT,MESSAGE_ID,MESSAGE',...ids.flatMap(id=>['-u',unitName(id)])]);
  const rows = out.trim().split('\n').filter(Boolean);
  return {runs:parseJournal(rows.map(row=>JSON.parse(row))), capped:rows.length===limit};
}
// Match only evidence written within this service invocation, including manual retries.
export function attachEvidence(run, detail) {
  if (!run.end || detail?.date !== run.at.slice(0,10)) return;
  const start = kstOrNull(detail.start), end = kstOrNull(detail.end);
  if (!start || !end || start<run.at || start>end || end>run.end) return;
  outcome(run,detail.status);
  if (errors.has(detail.error)) note(run,detail.error);
  if (run.failed) run.state='fail';
  else if (run.warning && run.state==='ok') run.state='warn';
}

async function readSmall(path) {
  try {
    const s = await lstat(path);
    if (s.isFile() && s.size <= 32768) return JSON.parse(await readFile(path,'utf8'));
  } catch { /* Missing evidence stays unknown. */ }
}
const validDate = s => typeof s === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d$/.test(s) && Number.isFinite(Date.parse(s+'+09:00'));
export function supplement(data) {
  if (!validDate(data?.at)) return null;
  const tasks = {};
  for (const key of ['runtime','collect','verify','decision','penny']) {
    const t = data.tasks?.[key];
    if (!['Ready','Running','Disabled','Queued'].includes(t?.state)) continue;
    tasks[key] = {state:t.state,last:validDate(t.last) ? t.last : null,next:validDate(t.next) ? t.next : null,
      code:Number.isSafeInteger(t.code) ? t.code : null};
  }
  const cloud = [];
  for (const run of (Array.isArray(data.cloud) ? data.cloud.slice(0,60) : [])) {
    if (!validDate(run?.at) || !Number.isSafeInteger(run.id) || !['success','failure','cancelled','pending'].includes(run.result)) continue;
    cloud.push({at:run.at,id:run.id,result:run.result,bars:count(run.bars)?run.bars:null,sessions:count(run.sessions)?run.sessions:null});
  }
  return {at:data.at,tasks,cloud};
}

export async function inspectPipelines(root) {
  const now = Date.now(), at = kst(now);
  const since = '@'+ Date.parse(kst(now-6*86400000).slice(0,10)+'T00:00:00+09:00')/1000;
  const issues = [];
  const attempt = (id,promise) => promise.catch(()=>{issues.push(id);return null;});
  const [regular, frequent, timers, services, health, extra] = await Promise.all([
    attempt('journal',journal(Object.keys(units).filter(id=>!['health','memory'].includes(id)),since,4000)),
    attempt('sampling',journal(['health','memory'],'1 day ago',7500)),
    attempt('timers',command('systemctl',['list-timers','--all','prism-*.timer']).then(JSON.parse)),
    attempt('services',command('systemctl',['list-units','--all','prism-*.service']).then(JSON.parse)),
    swingHealth(join(root,'prism-swing-health')),
    readSmall(join(root,'prism-pipeline','sources.json')),
  ]);
  if (regular?.capped || frequent?.capped) issues.push('limit');
  const runs = {...regular?.runs,...frequent?.runs};
  const resident = {};
  for (const name of ['agent-db1','agent-paper-status','watch-reader','pointb-quotes',
    'approved-release-mi','approved-release-dashboard','private-release-proxy','quick-access','tailscale-web','status-mcp','local-stage']) {
    const service = services?.find(t=>name==='approved-release-mi' ?
      /^prism-approved-release-mi-[a-f0-9]+\.service$/.test(t.unit) : t.unit==='prism-'+name+'.service');
    resident[name] = ['active','inactive','failed','activating','deactivating'].includes(service?.active) ? service.active : 'unknown';
  }
  const jobs = {};
  for (const id of Object.keys(units)) {
    const unit = unitName(id);
    const timer = timers?.find(t=>t.activates===unit);
    const active = services?.find(t=>t.unit===unit)?.active;
    const list = runs[id] || [];
    if (list.length > 240) list.splice(0,list.length-240);
    const last = list.at(-1);
    if (last && !last.end && ['activating','active'].includes(active)) last.state='running';
    jobs[id] = {unit, next:timer?.next>0 && timer.next<9e15 ? kst(timer.next/1000) : null,
      lastTrigger:timer?.last>0 && timer.last<9e15 ? kst(timer.last/1000) : null, runs:list.reverse()};
  }
  const paper = join(root,'prism-agent-db1','paper');
  for (const id of ['collect','verify','decision','hourly']) {
    for (const run of jobs[id].runs.slice(0,60)) {
      const day = run.at.slice(0,10);
      const slot = run.at.slice(11,13) + (run.at.slice(14,16)==='21' ? '2000' : '0000');
      const detail = await readSmall(id==='hourly' ? join(paper,'intraday',day,slot,'status.json')
        : join(paper,'status',day,id+'.json'));
      attachEvidence(run,detail);
    }
  }
  const checks = [];
  if (health.status === 200) {
    for (const [key,row] of Object.entries(health.body.rows)) {
      checks.push({key,state:row.state,reason:row.reason,at:row.at?.slice(0,19)??null});
    }
    const latest = jobs.health.runs.find(r=>r.end && r.at<=health.body.at.slice(0,19) && r.end>=health.body.at.slice(0,19));
    if (latest) {
      if (health.body.state==='warn' || health.body.state==='error') latest.state='warn';
      note(latest,'점검 경고·오류 ' + health.body.issues + '건');
    }
    if (health.body.stale) issues.push('stale');
  } else issues.push('health');
  const selectedMode=Boolean(await readSmall(join(root,'prism-watchlist','010060','forward','selection.json')));
  return {at,jobs,issues,checks,resident,selectedMode,extra:supplement(extra),
    orderSchedule:health.body.orderSchedule, symbols:health.body.symbols, calendar:health.body.calendar,
    timers:timers ? timers.filter(t=>byName.has(t.activates)).length : null,
    untracked:timers ? timers.filter(t=>!byName.has(t.activates)).length : null};
}
function kstOrNull(value) {
  return Number.isFinite(Date.parse(value)) ? kst(Date.parse(value)) : null;
}

let cache;
export function pipelineSnapshot(root) {
  if (!cache || cache.root!==root || Date.now()-cache.time>20000)
    cache = {root,time:Date.now(),promise:inspectPipelines(root)};
  return cache.promise;
}
