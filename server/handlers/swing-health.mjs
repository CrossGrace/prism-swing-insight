import {systemReport,jobNames} from './system-health.mjs';
import {referenceParts} from '../../dashboard/swing/gui/model.mjs';
import {observation} from './swing-observation.mjs';
import {readFile, lstat} from 'node:fs/promises';
import {join} from 'node:path';

const symbols = ['034830','012800','009270'];
const required = ['auth', ...symbols, '010060', 'services', 'disk', 'storage', 'gui', 'watch',
  'schedule', 'close010060', 'collect', 'verify', 'decision', 'r3', 'r4', 'final'];
const checks = [...required, 'db1','archive','close005850','account','bars','company','early','mcp'];
const firstChecks = {firstAuth:'auth', firstNxt:'nxt', firstBalance:'account'};
const states = new Set(['ok','warn','error','unknown','wait']);
const reasons = new Set(('nxtQuote checked timeout invalid offline identity restricted price emptyBook staleBook quote ' +
  'unconfigured balance incomplete cash auth service integrity backup sync close partial schedule missing hold waiting closed space warmup sessions history earlyHold archiveChart closeWait settling budget').split(' '));
const date = /^\d{4}-\d\d-\d\d$/;
const kstDay = time => new Date(time + 32400000).toISOString().slice(0,10);
const stamp = s => typeof s === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\+09:00$/.test(s) && Number.isFinite(Date.parse(s));
const validBook = v => [v?.price,v?.bid,v?.ask].every(n=>Number.isSafeInteger(n) && n>0) && v.ask>v.bid;
const valid = condition => { if (!condition) throw Error('invalid'); };

// Only re-emit known checks and public numeric observations. No raw collector errors or credentials.
export function projectHealth(data, now = Date.now()) {
  valid(data.version === 1 && stamp(data.at) && data.date === data.at.slice(0,10)
    && typeof data.session === 'boolean' && Date.parse(data.at) <= now);
  const stale = data.date !== kstDay(now) || now - Date.parse(data.at) > 7 * 60000;
  const selected = ['paper010060','paper005850','paper005930'].some(k=>k in data.rows);
  const active = ids => selected ? [...ids.filter(id=>id!=='r3' && id!=='r4'),
    'paper010060','paper005850','paper005930'] : ids;
  const extraChecks = ['nxt','research'].filter(id => id in data.rows);
  if (Object.keys(firstChecks).some(id => id in data.rows)) extraChecks.push(...Object.keys(firstChecks));
  const base=checkRows(data,now,stale,active([...checks,...extraChecks]),active(required).filter(id=>!['paper005850','paper005930'].includes(id)));
  const extra=observation(data,now,stale);
  if(extra.calendar && !stale && data.session){
    const alerts=Object.entries(extra.symbols).filter(([code,r])=>
      (['FAILED','STALE','CLOSE','PARTIAL'].includes(r.price.state)&&base.rows['close'+code]?.state!=='warn')||
      (['FAILED','NO_PLAN','UNVERIFIED','INCOMPLETE'].includes(r.state)&&base.rows['paper'+code]?.state!=='warn'));
    base.issues+=alerts.length;
    if(alerts.length && base.state==='ok')base.state='warn';
  }
  if(extra.calendarUnknown){ base.state='unknown'; base.paperReady=false; }
  return {...base,...extra};
}

function checkRows(data,now,stale,checks,required) {
  const rows = {};
  for (const id of checks) {
    if ((id === 'early' || id === 'mcp') && !data.rows[id]) {
      rows[id] = {state:'unknown', reason:'missing', at:data.at, ms:0, lastOk:null, values:{}};
      continue;
    }
    try {
      const {state,reason,at,ms,lastOk,values} = data.rows[id];
      valid(states.has(state) && reasons.has(reason) && stamp(at) && at.slice(0,10) === data.date
        && Date.parse(at) <= now && Number.isSafeInteger(ms) && ms >= 0
        && (lastOk === null || stamp(lastOk) && Date.parse(lastOk) <= Date.parse(at)));
      const safe = {};
      if(id==='services' && Array.isArray(values.failedJobs)){
        const failed=Object.keys(jobNames).filter(job=>values.failedJobs.includes(job));
        // Without the list of stopped units the states could not be matched to names.
        if(failed.length && Array.isArray(values.stopped))safe.failedJobs=failed;
        if(failed.includes('swing-evening'))safe.eveningFailed=true;
      }
      if(id==='services' && Array.isArray(values.waitingJobs) && values.waitingJobs.includes('policy-lab'))safe.labWaiting=true;
      if(id==='collect' && reason==='partial')safe.missing=referenceParts(values.missing);
      const nxt = id === 'nxt' || id === 'firstNxt';
      if (id in firstChecks && state !== 'wait' && reason !== 'missing')
        valid(data.session && at.slice(11,16)==='08:05' && Date.parse(at)<=Date.parse(data.at));
      if (id === 'firstAuth' && state === 'ok') valid(reason === 'checked');
      if (id === 'firstBalance' && state === 'ok') valid(reason === 'balance');
      for (const k of nxt ? ['price','bid','ask'] : id in firstChecks ? [] : ['price','regular','continuous','limit','unit','free','count','total','minute']) {
        if (values[k] != null) {
          valid(Number.isSafeInteger(values[k]) && values[k] >= 0);
          safe[k] = values[k];
        }
      }
      if (!(id in firstChecks) && typeof values.day === 'string' && date.test(values.day)) safe.day = values.day;
      if (id==='storage' && ['005850','005930','010060'].includes(values.minuteGapSymbol))
        safe.minuteGapSymbol=values.minuteGapSymbol;
      if (state === 'ok' && [...symbols,'010060'].includes(id))
        valid(reason === 'quote' && safe.price > 0 && safe.limit === safe.price && safe.unit > 0 && safe.day);
      if (nxt && state === 'ok')
        valid(reason === 'nxtQuote' && validBook(safe));
      if (reason === 'balance') valid((id === 'account' || id === 'firstBalance') && state === 'ok' && safe.total == null);
      if (id === 'account' && (safe.total != null || safe.count != null))
        valid(safe.total === symbols.length && safe.count <= safe.total && (state === 'ok') === (safe.count === safe.total));
      if (reason === 'sessions') valid(state === 'ok' && safe.regular > 0 && safe.price > 0);
      rows[id] = {state,reason,at,ms,lastOk,values:safe};
    } catch (error) {
      if(id !== 'nxt' && id !== 'research' && !(id in firstChecks) && !id.startsWith('paper'))throw error;
      rows[id]={state:'unknown',reason:'missing',at:data.at,ms:0,lastOk:null,values:{}};
    }
  }
  const passed = id => rows[id].state === 'ok';
  const count = symbols.filter(passed).length;
  // An empty book before the open is expected. It is neither a pass nor a lost quote.
  const waiting = symbols.filter(id => rows[id].state === 'wait').length;
  const sampled = symbols.some(id => !['wait','unknown'].includes(rows[id].state));
  // Preserve the original row. A later successful check can clear only its own alert.
  for (const [id,follow] of Object.entries(firstChecks)) {
    const first=rows[id], later=rows[follow];
    const retry=data.firstRetry?.[id];
    const auth=data.firstRetry?.firstAuth;
    if (rows.firstAuth?.state==='error' && first && ['error','unknown'].includes(first.state)
        && first.at===rows.firstAuth.at && (id!=='firstNxt' || validBook(retry?.values))
        && first.reason!=='missing' && auth?.state==='ok' && auth.reason==='checked'
        && retry?.state==='ok' && retry.at===auth.at && stamp(retry.at)
        && retry.at.startsWith(data.date+'T08:06:') && Date.parse(retry.at)<=Date.parse(data.at)
        && Date.parse(retry.at)-Date.parse(first.at)>=61000
        && retry.reason===({firstAuth:'checked',firstNxt:'nxtQuote',firstBalance:'balance'})[id]) {
      first.recoveredAt=retry.at;
      continue;
    }
    if (first && ['error','warn','unknown'].includes(first.state) && first.reason!=='missing'
        && later?.state==='ok' && later.at.slice(11,16)==='08:30' && later.at>first.at
        && (follow!=='account' || later.reason==='balance' || later.values.total===symbols.length))
      first.recoveredAt=later.at;
  }
  const issues = checks.filter(id => !rows[id].recoveredAt && ['warn','error'].includes(rows[id].state));
  const down = issues.some(id => rows[id].state === 'error' && id !== 'nxt' && id !== 'firstNxt' && !symbols.includes(id))
    || sampled && count + waiting < 2;
  const state = stale ? 'unknown' : down ? 'error' : issues.length ? 'warn'
    : checks.some(id => rows[id].state === 'unknown' && !rows[id].recoveredAt) ? 'unknown' : 'ok';
  const ready = !stale && data.session && required.every(passed)
    && (rows.bars.state === 'wait' || passed('bars'));
  return {at:data.at, session:data.session, stale, rows, state, issues:issues.length,
    faults:issues.filter(id => rows[id].state === 'error').length,
    count, sampled, paperReady:ready, decisionEligible:false};
}

export async function swingHealth(root,env=process.env) {
  if (!root) return {status:503, body:{state:'unknown'}};
  try {
    const file = join(root, 'latest.json');
    const s = await lstat(file);
    valid(s.isFile() && s.size <= 32768);
    const body = projectHealth(JSON.parse(await readFile(file,'utf8')));
    await tailscaleHealth(root,body);
    body.system=await systemReport(body,env);
    const {error,warn}=body.system.counts;
    body.state=body.system.state;
    body.faults=error;
    body.issues=error+warn;
    return {status:200, body};
  } catch {
    return {status:503, body:{state:'unknown'}};
  }
}


// No fallback connector. An absent heartbeat must remain visible.
async function tailscaleHealth(root, body) {
  const file = join(root,'tailscale-web.json');
  let row = {state:'unknown', reason:'missing', at:null, lastOk:null, values:{}};
  try {
    const info = await lstat(file);
    valid(info.isFile() && info.size <= 512);
    const {at,ok,host} = JSON.parse(await readFile(file,'utf8'));
    const age = Date.now()-Date.parse(at);
    if(stamp(at)&&age>=0)row.at=at;
    valid(stamp(at) && age >= 0 && age < 150000 && typeof ok === 'boolean');
    if (ok) valid(typeof host === 'string' && /^[a-z0-9-]{1,63}\.[a-z0-9-]{1,63}\.ts\.net$/.test(host));
    row = {state:ok?'ok':'error',reason:ok?'checked':'offline',at,lastOk:ok?at:null,values:ok?{host}:{}};
  } catch { /* Keep unknown for missing, stale or malformed evidence. */ }
  body.rows.tailscale = row;
  if (row.state !== 'ok') {
    body.issues++;
    if (row.state === 'error') body.faults++;
    if (body.state === 'ok') body.state = 'warn';
  }
}
