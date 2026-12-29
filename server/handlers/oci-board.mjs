import {displayIndicators} from './db1-indicators.mjs';
import {modelLabel} from '../../dashboard/swing/policy-lab/runtime/agentic-decisions.mjs';
import {referenceParts} from '../../dashboard/swing/gui/model.mjs';
import {changes} from '../../tools/pointb_compare.mjs';
import {prepared, stats} from '../../tools/pointb_session.mjs';
import {createHash} from 'node:crypto';
import {R4,replayR4} from '../../tools/oci_r4.mjs';
import {researchReplay} from '../../tools/point_b_agentic.mjs';
import {readFile, stat} from 'node:fs/promises';
import {join} from 'node:path';
import {isDeepStrictEqual as same} from 'node:util';
import {parseEnv} from 'node:util';
import {get} from 'node:http';

const day = t => new Date(Date.parse(t) + 32400000).toISOString().slice(0, 10);
const date = s => typeof s === 'string' && /^\d{4}-\d\d-\d\d$/.test(s) && new Date(s).toJSON()?.startsWith(s);
const requireValue = ok => { if (!ok) throw Error('unavailable'); };
const list = (v, max) => { requireValue(Array.isArray(v) && v.length <= max); return v; };
const text = s => typeof s === 'string' ? s.replace(/https?:\/\/\S+/gi, '[링크 생략]').slice(0, 4096) : null;
const pick = (row, keys) => Object.fromEntries(keys.split(' ').map(k =>
  [k, Number.isFinite(row[k]) ? row[k] : text(row[k])]));
const numbers = (v, n) => list(v, n).map(x => { requireValue(Number.isFinite(x)); return x; });
const optional = async fn => { try { return await fn(); } catch { return null; } };

async function localJson(port, path, headers = {}) {
  const res = await new Promise((resolve, reject) => {
    get({hostname:'127.0.0.1', port, path, headers, agent:false, signal:AbortSignal.timeout(2800)},
      resolve).on('error', reject);
  });
  if (res.statusCode !== 200 || !res.headers['content-type']?.startsWith('application/json')) {
    res.destroy();
    throw Error('unavailable');
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of res) {
    requireValue((size += chunk.length) <= 1024 * 1024);
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks));
}

const settlements = m => list(m.trades,1000).map(t=>pick(t,'opened closed net pnl'));

// Read only the two named reports from an operator-selected OCI price study.
export function priceStudy(result, plans) {
  requireValue(result.mode === 'PRICE_ONLY_RESEARCH' && result.observedAgentReturn === null &&
    result.decisionEligible === false && result.missing.length === 0 && result.invalid.length === 0 &&
    date(result.from) && date(result.to) && result.days === list(plans, 250).length + 1);
  const actions = {ALLOW:0, WAIT:0, AVOID:0};
  let previous = result.from;
  const days = plans.map(p => {
    requireValue(date(p.date) && previous < p.date && Object.hasOwn(actions, p.action) &&
      ['LOW','MEDIUM','HIGH'].includes(p.risk) && Number.isFinite(p.base) && Number.isFinite(p.trial));
    previous = p.date;
    actions[p.action]++;
    const fills = rows => list(rows, 100).map(f => pick(f, 'time side price qty reason'));
    return {...pick(p, 'date action risk why warning priorClose held avg base trial'),
      buy:list(p.buy, 20).map(o => pick(o, 'price weight status')), sells:numbers(p.sells, 20),
      fills:fills(p.fills), baseFills:fills(p.baseFills)};
  });
  requireValue(previous === result.to && Object.keys(actions).every(k => actions[k] === result.actions[k]));
  const metric = m => {
    requireValue(Number.isFinite(m.net) && Number.isFinite(m.drawdown) &&
      Number.isSafeInteger(m.count) && m.count === m.trades.length && m.wins + m.losses <= m.count);
    return pick(m, 'net drawdown count wins losses winRate avgWin avgLoss payoff withoutBestPnlPct');
  };
  const scenarios = {};
  for (const key of ['normal', 'stress', 'lastFive']) {
    const {base, trial} = result[key];
    scenarios[key] = {base:metric(base), trial:metric(trial)};
    if (key==='normal') {
      scenarios.normal.base.settlements=settlements(base);
      scenarios.normal.trial.settlements=settlements(trial);
    }
  }
  for (const k of ['base','trial']) requireValue(Math.abs(days.at(-1)[k] - scenarios.normal[k].net) < 1e-6);
  return {from:result.from, to:result.to, days, actions, scenarios};
}

async function readStudy(directory) {
  const reports = await Promise.all(['result.json','daily-plans.json'].map(async name => {
    const path = join(directory, name);
    requireValue((await stat(path)).size < 512000);
    return JSON.parse(await readFile(path, 'utf8'));
  }));
  return priceStudy(...reports);
}

export function boardStatus(data, today) {
  requireValue(data.date === today && day(data.updated) === today);
  const rows = list(data.rows, 3).map(row => ({...pick(row, 'task name time enabled status started ended'),
    ...(row.task==='collect' && row.status==='PARTIAL' ? {missing:referenceParts(row.missing)} : {})}));
  requireValue(rows.map(row => row.task).join() === 'collect,verify,decision');
  const p = data.plan;
  const ready = ['PAPER_READY','ALREADY_SAVED'].includes(rows[2].status);
  const plan = ready && p?.action ? {...pick(p,'action risk priorClose basis rationale warning'),
    buys:list(p.buys, 20).map(b => pick(b,'limit qty')), sells:numbers(p.sells, 20)} : null;
  const history=list(data.history??[],7).map((record,i)=>{
    requireValue(date(record.date) && record.date<=today && (!i || record.date<data.history[i-1].date));
    const entry={date:record.date,status:text(record.status)};
    if(record.status==='FAILED' && record.reason==='VERIFY_FAILED') entry.reason='VERIFY_FAILED';
    if(['PAPER_READY','ALREADY_SAVED'].includes(record.status)) {
      requireValue(['ALLOW','WAIT','AVOID'].includes(record.action) && ['LOW','MEDIUM','HIGH'].includes(record.risk)
        && day(record.completed)===record.date && Date.parse(record.completed)<=Date.parse(data.updated));
      Object.assign(entry,pick(record,'action risk completed rationale warning'));
      entry.modelLabel=modelLabel(record);
      const info=record.inputs;
      if (['REFERENCE','PRICE_ONLY','PRICE_INDEX'].includes(info?.mode) &&
          [info.today,info.prior,info.history].every(n=>Number.isInteger(n) && n>=0 && n<=7)) {
        entry.inputs=pick(info,'mode today prior history');
        if(info.indexClose===true)entry.inputs.indexClose=true;
      }
    }
    return entry;
  });
  return {date:today, rows, plan, history};
}

export function dbView(data, kind, asOf) {
  requireValue(data.lane === 'archive' && data.symbol === '010060' && data.decisionEligible === false &&
    Date.parse(data.as_of) === Date.parse(asOf) && ['partial','complete','stale'].includes(data.status));
  const visible = t => {
    const delta = Date.parse(t) - Date.parse(asOf);
    const micros = value => (value.match(/\.(\d+)/)?.[1] ?? '').padEnd(6,'0');
    return delta < 0 || delta === 0 && micros(t) <= micros(asOf);
  };
  if (kind === 'market') {
    requireValue(data.origin === 'receipt' && data.interval === '1d');
    let prior = '';
    const prices = list(data.points, 120).map(p => {
      requireValue(date(p.day) && p.day > prior && p.day <= day(asOf) && visible(p.available_at) &&
        visible(p.first_seen_at) && visible(p.end));
      prior = p.day;
      const [open, high, low, close, volume] = numbers(['open','high','low','close','volume'].map(k =>
        /^\d+(\.\d+)?$/.test(p[k]) ? Number(p[k]) : NaN), 5);
      requireValue(low > 0 && low <= Math.min(open,close) && high >= Math.max(open,close));
      return {date:p.day, open, high, low, close, volume};
    });
    requireValue(prices.length && prices.length === data.count);
    return {prices, status:data.status, gaps:list(data.gaps, 200).filter(date)};
  }
  requireValue(data.origin === 'reference');
  return list(data.blocks, 250).map(b => {
    requireValue(['GLOBAL','KR.010060'].includes(b.scope) && date(b.market_date) &&
      b.market_date <= day(asOf) && visible(b.inserted_at) && visible(b.available_at));
    return {...pick(b, 'market_date scope origin inserted_at available_at'),
      items:list(b.items, 32).map(i => pick(i, 'section text'))};
  });
}

async function readDb(root, kind, asOf, days=30) {
  const {PRISM_DB_READER: key} = parseEnv(await readFile(join(root, 'READER.env'), 'utf8'));
  requireValue(key);
  const params = kind === 'market' ? {origin:'receipt', interval:'1d', bars:'120'} :
    {origin:'reference', from:day(new Date(Date.parse(asOf) - days * 86400000).toISOString())};
  const query = new URLSearchParams({symbol:'010060', as_of:asOf, format:'json', ...params});
  const data = await localJson(18787, '/api/' + kind + '/read?' + query, {Authorization:'Bearer ' + key});
  return dbView(data, kind, asOf);
}

// DB1 stores shared market summaries alongside OCI. Keep issuer data scoped to OCI.
export async function attachBoard(result, env = process.env, read = readDb) {
  const {body} = result;
  const root = env.PRISM_OCI_BOARD_ROOT;
  if (!root || result.status !== 200 || body.selected) return result;
  const asOf = body.mi?.asOf ?? new Date().toISOString();
  if (body.view==='market-intelligence' && body.watch && body.watch.ticker===body.ticker && body.watch.decisionEligible===false) {
    const blocks=await optional(()=>read(root,'intelligence',asOf,120));
    const global=blocks?.filter(b=>b.scope==='GLOBAL') ?? null;
    body.watch.macro=global;
    if (body.ticker==='010060') body.oci={reference:blocks};
    Object.assign(body.watch,await displayIndicators(root,global,asOf,env.PRISM_DISPLAY_FRED_ROOT));
    return result;
  }
  if (body.ticker!=='010060') return result;
  const board = {};
  const tasks = [];
  const include = (key, fn) => tasks.push(optional(fn).then(value => { board[key] = value; }));
  // 40 KB that only the paper view draws.
  if (body.view==='paper-policy')
    include('study', () => readStudy(env.PRISM_OCI_STUDY));
  if (['live-status','agentic-decision'].includes(body.view))
    include('schedule', async () => boardStatus(await localJson(18789, '/status.json'), day(asOf)));
  if (body.view === 'live-status') include('market', () => read(root, 'market', asOf));
  if (body.view === 'market-intelligence') include('reference', () => read(root, 'intelligence', asOf));
  await Promise.all(tasks);
  if (board.study && body.view==='paper-policy') {
    const days=await optional(async()=>prepared(await studyPrices(env.PRISM_OCI_STUDY,board.study)));
    if (days) board.prices=days.map(({date,bars,high,low,close})=>({date,open:bars[0].open,high,low,close}));
    board.pattern=await optional(()=>readPatterns(root,board.study,days,env.PRISM_OCI_R3,env.PRISM_OCI_STUDY));
  }
  if (board.schedule)
    board.intraday=await optional(()=>intraday(root,day(asOf)));
  if (tasks.length) body.oci = board;
  return result;
}

async function studyPrices(dir,study) {
  const dates = [study.from,...study.days.map(row => row.date)];
  const file = join(dir,'minutes.json');
  requireValue((await stat(file)).size <= 5000000);
  const data = JSON.parse(await readFile(file,'utf8'));
  requireValue(data.version === 1 && data.ticker === '010060' && !data.synthetic &&
    data.sessions.length === dates.length && data.sessions.every(([d],i) => d === dates[i]));
  return data;
}

// Resolve an exact study day only, without exposing a file or a generic data query.
export async function studySession(query, env = process.env) {
  const ticker = query.get('ticker'), view = query.get('view'), target = query.get('date');
  if (view !== 'paper-policy' || ticker !== '010060' || query.size !== 3 || !date(target) ||
      !env.PRISM_OCI_BOARD_ROOT || !env.PRISM_OCI_STUDY) return {status:400,body:{state:'invalid'}};
  const result = await optional(async () => {
    const dir = env.PRISM_OCI_STUDY;
    const study = await readStudy(dir);
    const dates = [study.from,...study.days.map(row => row.date)];
    const index = dates.indexOf(target);
    requireValue(index >= 0);
    const data = await studyPrices(dir,study);
    let prior = '';
    const bars = list(data.sessions[index][1], 1440).map(([time,...values]) => {
      requireValue(typeof time === 'string' && /^(?:[01]\d|2[0-3])[0-5]\d00$/.test(time) && time > prior);
      prior = time;
      const [open,high,low,close,volume] = numbers(values,5);
      requireValue(low > 0 && low <= Math.min(open,close) && high >= Math.max(open,close) && volume >= 0);
      return [time,open,high,low,close,volume];
    });
    requireValue(bars.length > 0);
    return {ticker,view,date:target,bars};
  });
  return result ? {status:200, body:result} : {status:404,body:{state:'unavailable'}};
}

const candidates = ['drop','pattern','rebound','flow'];
export function patternStudy(report, study) {
  requireValue(report.mode==='PATTERN_REPLAY' && report.decisionEligible===false &&
    report.from===study.from && report.to===study.to && study.days.some(d=>d.date===report.split));
  const scenarios={};
  for (const key of ['normal','stress','early','late']) {
    scenarios[key]={};
    for (const name of ['base',...candidates]) {
      const m=report.scenarios[key][name];
      requireValue(Number.isFinite(m.net) && Number.isFinite(m.drawdown) && m.drawdown>=0 &&
        Number.isSafeInteger(m.count) && m.trades.length===m.count && m.wins+m.losses<=m.count);
      if (name==='base' && study.scenarios[key])
        requireValue(m.net===study.scenarios[key].base.net && m.drawdown===study.scenarios[key].base.drawdown);
      scenarios[key][name]=pick(m,'net drawdown count wins losses winRate avgWin avgLoss payoff withoutBestPnlPct activeDays adjustedFills');
    }
  }
  const days=study.days.map(({date})=>{
    let prior=0;
    const checks=list(report.signals[date],6).map(x=>{
      requireValue(Number.isInteger(x.at) && x.at>prior && x.at%60===0 && x.at>=600 && x.at<=960);
      prior=x.at;
      const levels=candidates.map(k=>x.methods[k][0]);
      requireValue(levels.every(v=>Number.isInteger(v) && v>=1 && v<=7));
      return {...pick(x,'at drop recovery score relativeVolume'), levels,
        samples:['1m','5m'].map(k=>x.patterns?.[k]?.n ?? null)};
    });
    return {date,checks};
  });
  return {days,scenarios,split:report.split};
}

// The pattern report stores trades, not individual fills. Only show a replay if
// its settlement and complete sequence of closed trades match the saved report.
export function patternLedger(days, report, method) {
  const revisions=new Map(days.slice(1).map(({date})=>[date,changes(report.signals[date],method)]));
  const run=researchReplay(days,null,false,{changes:revisions});
  return verifiedLedger(days,run,report.scenarios.normal[method]);
}

function verifiedLedger(days,run,saved) {
  const curve=[];
  const result=stats(days,run,false,(date,net)=>curve.push({date,net}));

  requireValue(['net','drawdown','count','entries','shares'].every(k=>result[k]===saved[k]) &&
    result.trades.every((t,i)=>Object.keys(t).every(k=>t[k]===saved.trades[i]?.[k])));
  const sessions=new Map(days.map(d=>[d.date,d.bars]));
  const fills=list(run.events,2000).map(({date,minute,side,price,qty,reason})=>
    ({date,time:sessions.get(date).find(b=>b.minute===minute).time,side,price,shares:qty,reason:reason??null}));
  return {curve,fills,settlements:settlements(saved)};
}

export const R3={dip:10,gap:0.625,take:[7,9,11],hour:'pattern',weight:[15,15,15,15,20,20,0],strength:1};

// Compare the frozen R3 ledger to this study's bars and original hourly signals.
// Nothing in this projection is an order or an input to the morning decision.
export function r3Ledger(days, study, signals, active, audit) {
  const policy=R3;
  requireValue(active.mode==='PAPER_ONLY' && active.decisionEligible===false &&
    active.name==='OCI-20261219-R3' && active.symbol==='010060' && date(active.firstDay) &&
    active.firstDay>study.to && same(active.c,policy) && same(audit.c,policy));
  const plans=new Map(), revisions=new Map();
  requireValue(days.length===study.days.length+1 && days[0].date===study.from &&
    Object.keys(audit.plans).length===study.days.length && Object.keys(audit.amendments).length===study.days.length);
  for (const [i,row] of study.days.entries()) {
    const d=row.date, op=audit.plans[d];
    const allow=row.action!=='AVOID' && row.risk!=='HIGH';
    requireValue(d===days[i+1].date && Number.isFinite(op.entryDip) && op.entryDip>=7.5 && op.entryDip<=12.5 &&
      same(op,{status:allow?'ALLOW':'WAIT',entryDip:op.entryDip,spacing:policy.gap,targets:policy.take,weights:policy.weight}));
    const updates=allow?changes(signals[d],policy.hour):[];
    requireValue(same(updates,audit.amendments[d]));
    plans.set(d,op);
    revisions.set(d,updates);
  }
  const run=researchReplay(days,plans,false,{changes:revisions});
  const saved=audit.audit.final;
  requireValue(same(run.events,audit.fills) && same(stats(days,run),saved));
  return {mode:'PAPER_ONLY',decisionEligible:false,firstDay:active.firstDay,
    ...pick(saved,'net drawdown count wins losses winRate avgWin avgLoss payoff'),
    ...verifiedLedger(days,run,saved)};
}

async function readR3(dir,days,study,signals) {
  async function load(name) {
    const path=join(dir,name);
    requireValue((await stat(path)).size<2000000);
    return JSON.parse(await readFile(path,'utf8'));
  }
  const active=await load('active.json');
  const view=r3Ledger(days,study,signals,active,await load('audit.json'));
  view.latest=await optional(async()=>{
    const r=await load('latest.json');
    requireValue(r.policy===active.name && r.mode==='PAPER_ONLY' && r.decisionEligible===false &&
      date(r.date) && day(r.updated)===r.date && ['PENDING','PREOPEN','INTRADAY','MARKED','CLOSED'].includes(r.status));
    const current={date:r.date,status:r.status,updated:new Date(r.updated).toISOString()};
    if (['PREOPEN','INTRADAY','MARKED'].includes(r.status)) {
      requireValue(r.from===active.firstDay && r.date>=r.from);
      for (const side of ['fixed','candidate']) {
        const m=r[side].totals;
        if (m===null && r.status==='PREOPEN') continue;
        requireValue(Number.isFinite(m.net));
        current[side]=m.net;
      }
    }
    return current;
  });
  return view;
}

async function readPatterns(root, study, days, r3Dir, studyDir) {
  const path=join(root,'paper','pattern-comparison.json');
  requireValue((await stat(path)).size<1000000);
  const report=JSON.parse(await readFile(path,'utf8'));
  const view=patternStudy(report,study);
  if (days) {
    view.r4=await optional(()=>readR4(root,days,report,studyDir,study));
    if (r3Dir) view.r3=await optional(()=>readR3(r3Dir,days,study,report.signals));
    view.ledgers={};
    for (const method of candidates)
      view.ledgers[method]=await optional(()=>patternLedger(days,report,method));
  }
  return view;
}

async function intraday(root,today) {
  const dir=join(root,'paper','intraday',today);
  const load=async path=>{
    requireValue((await stat(path)).size<300000);
    return JSON.parse(await readFile(path,'utf8'));
  };
  const rows=[];
  for (let hour=10;hour<=16;hour++) {
    const status=await optional(()=>load(join(dir,hour+'0000','status.json')));
    if (status?.date===today) rows.push({hour,status:text(status.status),drop:status.signal?.drop??null});
  }
  const s=await optional(()=>load(join(dir,'book.json')));
  const q=s?.projection;
  return {date:today,rows,book:q?{...pick(q,'level shares stage'),observed:text(s.observed),
    buys:list(q.buys,6).map(b=>pick(b,'limit qty')),sells:numbers(q.sells,3),
    revisions:list(s.edits,420).length}:null};
}

// A frozen replay is selectable only if every fill matches the search winner.
export function r4Ledger(days,signals,answers) {
  requireValue(days.length===67 && days[0].date==='2026-09-11' && days.at(-1).date==='2026-12-18');
  const run=replayR4(days.slice(1).map((d,i)=>{
    requireValue(d.complete && [919,979].includes(d.bars.at(-1).minute));
    return {...d,continuousLast:d.bars.at(-1).minute,signals:signals[d.date],answer:answers[i],ids:['PRICE']};
  }));
  requireValue(createHash('sha256').update(JSON.stringify(run.events)).digest('hex')===
    '61763441902ba63177d199f8c9b52bd70b4a09fb9842dc6ea4ec94db7471799a');
  const saved=stats(days,run);
  requireValue(saved.count===11 && saved.shares===0 && saved.drawdown===4.662416341780718);
  return {mode:'PAPER_ONLY',decisionEligible:false,firstDay:R4.firstDay,terms:R4.terms,id:R4.id,
    ...pick(saved,'net drawdown count wins losses winRate avgWin avgLoss payoff'),
    ...verifiedLedger(days,run,saved)};
}

async function readR4(root,days,report,studyDir,study) {
  const dir=join(root,'paper','r4');
  async function load(name) {
    const path=join(dir,name);
    requireValue((await stat(path)).size<1000000);
    return JSON.parse(await readFile(path,'utf8'));
  }
  requireValue(days.length===67);
  const labels=new Set();
  const answers=await Promise.all(days.slice(1).map(async d=>{
    requireValue(date(d.date));
    const path=join(studyDir,'blind',d.date,'answer.json');
    requireValue((await stat(path)).size<50000);
    const reply=JSON.parse(await readFile(path,'utf8'));
    labels.add(modelLabel(reply));
    const {answer,web}=reply;
    requireValue(web===false && same(answer.evidence_ids,['PRICE']) && same(answer.links,[]));
    return answer;
  }));
  const view=r4Ledger(days,report.signals,answers);
  // Attribute the frozen replay only from its original responses.
  view.modelLabel=labels.has(null)?null:labels.size===1?[...labels][0]:'여러 모델';
  if(study.days.length===answers.length && study.days.every((d,i)=>d.date===days[i+1].date &&
      d.action===answers[i].action && d.risk===answers[i].risk))study.modelLabel=view.modelLabel;
  view.latest=await optional(async()=>{
    const x=await load('latest.json');
    requireValue(x.policy==='R4' && x.firstDay===view.firstDay && x.mode==='PAPER_ONLY' &&
      x.decisionEligible===false && date(x.date) && day(x.updated)===x.date &&
      ['PENDING','PREOPEN','INTRADAY','MARKED','CLOSED','MISSING'].includes(x.status));
    const current={date:x.date,status:x.status,updated:new Date(x.updated).toISOString()};
    const missing=list(x.missingBeforeStart??[],1000);
    requireValue(missing.every((d,i)=>date(d) && d<=x.date && (i?d>missing[i-1]:d===view.firstDay)));
    current.missingBeforeStart=missing;
    if(x.status==='MISSING') requireValue(missing.at(-1)===x.date && x.startedOn===null);
    if (['PREOPEN','INTRADAY','MARKED'].includes(x.status)) {
      const start=x.startedOn??view.firstDay;
      requireValue(date(start) && start<=x.date && (missing.length?start>missing.at(-1):start===view.firstDay));
      current.startedOn=start;
      requireValue(x.date>=view.firstDay && x.id===R4.id && Number.isSafeInteger(x.shares) && x.shares>=0 &&
        Number.isFinite(x.cash) && x.cash>=0 && Number.isFinite(x.equity) && x.equity>=x.cash &&
        x.equity===x.cash+x.shares*x.mark && Number.isSafeInteger(x.missingHours) && x.missingHours>=0);
      const buys=list(x.buys,6).map(({limit,qty})=>{
        requireValue([limit,qty].every(n=>Number.isSafeInteger(n) && n>0));
        return {limit,qty};
      });
      Object.assign(current,pick(x,'cash shares equity missingHours'),{buys,sells:numbers(x.sells,3)});
    }
    return current;
  });
  return view;
}
