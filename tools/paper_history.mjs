// Fixed retrospective paper study. No dashboard POST, clock injection, model client or order path.
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {createInterface} from 'node:readline';
import {Readable} from 'node:stream';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {join} from 'node:path';
import {existsSync,lstatSync,mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {calendarVersion,sessions} from './krx_sessions_2026.mjs';
import {digest,preopenDeadline} from './local_market_intelligence_verification.mjs';
import {cumulativeContext} from '../server/paper-context.mjs';
import {check,PaperError,utc} from '../server/paper-intelligence.mjs';
import {validOpinion} from '../server/paper-decision.mjs';
import {AGENT_VERSION} from '../dashboard/swing/policy-lab/runtime/agentic-decisions.mjs';
import {LUNA_EFFORT,LUNA_MODEL} from '../dashboard/swing/policy-lab/runtime/v3-decisions.mjs';

const dates = ['01','02','03','04','07','08','09','10','11','14'].map(d => '2026-12-'+d);
const plan = {calendarVersion,dates,ticker:'010060',cutoff:'08:40:00+09:00',maxAgeMs:1800000,summaryLimit:100,
  policy:'historical-cumulative-v1',version:AGENT_VERSION,model:LUNA_MODEL,effort:LUNA_EFFORT};
const now = () => new Date().toISOString();
const reader = fileURLToPath(new URL('./paper_history_reader.py',import.meta.url));

async function withReader({snapshot,sha256,transport}, work) {
  const proc = spawn('python3',['-IB',reader,snapshot,sha256,transport],
    {env:{PATH:process.env.PATH},stdio:['pipe','pipe','ignore']});
  const closed = once(proc,'close').catch(()=>[1]);
  const lines = createInterface({input:proc.stdout})[Symbol.asyncIterator]();
  const timeout = setTimeout(()=>proc.kill(), 210000);
  proc.stdin.on('error',()=>{}); // A failed child is checked via EOF and close.
  async function next() {
    const line = await lines.next();
    check(!line.done,'READER_UNAVAILABLE');
    return line.value;
  }
  try {
    const hello = JSON.parse(await next());
    check(hello.transport === transport && Number.isInteger(hello.port) && hello.port > 0 && hello.port <= 65535);
    const env = {PRISM_MI_LANE:'archive',PRISM_MI_PORT:String(hello.port)};
    const get = transport === 'tcp' ? undefined : async (_,route,params)=>{
      proc.stdin.write('/v1/'+route+'?'+new URLSearchParams(params)+'\n');
      const line = await next();
      return Object.assign(Readable.from([Buffer.from(line.slice(4))]),
        {statusCode:Number(line.slice(0,3)),headers:{'content-type':'application/json'}});
    };
    const rows = await work({env,get,maxAgeMs:plan.maxAgeMs,summaryLimit:plan.summaryLimit});
    proc.stdin.end();
    const [status] = await closed;
    check(status === 0,'READER_UNAVAILABLE');
    return rows;
  } finally {
    proc.stdin.end();
    const stop = setTimeout(()=>proc.kill(),2000);
    await closed;
    clearTimeout(stop);
    clearTimeout(timeout);
  }
}

function load(file) {
  const stat = lstatSync(file);
  check(stat.isFile() && stat.nlink === 1 && !(stat.mode & 0o077) && stat.size <= 8*1024*1024,'INVALID_LEDGER');
  return JSON.parse(readFileSync(file,'utf8'));
}

function checkpoint(file, value) {
  // No overwrite. A crash leaves an invalid file or a reservation requiring inspection.
  if (!existsSync(file)) writeFileSync(file,JSON.stringify(value)+'\n',{flag:'wx',mode:0o600,flush:true});
  check(digest(load(file)) === digest(value),'CHECKPOINT_CONFLICT');
}

async function prepare(config,date) {
  const asOf = utc(date+'T'+plan.cutoff);
  check(Date.parse(asOf) < preopenDeadline(date) && preopenDeadline(date) < Date.now(),'NOT_HISTORICAL');
  const base = {date,asOf,pit:false,blindEligible:false,action:null,returnPct:null};
  try {
    const {evidence,coverage} = await cumulativeContext(config,{ticker:plan.ticker,date,asOf});
    const request = {mode:'historical-paper',pit:false,blindEligible:false,policy:plan.policy,
      version:plan.version,model:plan.model,effort:plan.effort,ticker:plan.ticker,date,asOf,evidence,coverage};
    return {row:{...base,status:'RETROSPECTIVE_ONLY',coverage,requestHash:digest(request)},request};
  } catch (e) {
    if (!(e instanceof PaperError)) throw e;
    return {row:{...base,status:'UNVERIFIED',reason:e.message,coverage:e.coverage ?? null,
      afterCutoff:e.afterCutoff ?? [],requestHash:null},request:null};
  }
}

async function opinion(file, request, manifestHash, decide) {
  const claimFile = file+'.claim';
  const requestHash = digest(request);
  if (!existsSync(claimFile)) {
    check(!existsSync(file),'ORPHAN_RESULT');
    const started = now();
    writeFileSync(claimFile,JSON.stringify({manifestHash,requestHash,started}),{flag:'wx',mode:0o600,flush:true});
    const signal = AbortSignal.timeout(45000);
    let timer;
    try {
      const answer = await Promise.race([decide(structuredClone(request),{signal}),
        new Promise((_,reject)=>{timer=setTimeout(reject,45000);})]);
      const finished = now();
      check(validOpinion(answer,request.evidence) && finished >= started
        && Date.parse(finished)-Date.parse(started) <= 45000);
      const record = {manifestHash,requestHash,started,finished,opinion:answer};
      checkpoint(file,{record,hash:digest(record)});
    } catch { throw new PaperError('REVIEW_UNRESOLVED_CLAIM'); }
    finally { clearTimeout(timer); }
  }
  const claim = load(claimFile);
  check(claim.requestHash === requestHash && claim.manifestHash === manifestHash,'CLAIM_CONFLICT');
  check(existsSync(file),'REVIEW_UNRESOLVED_CLAIM');
  const {record,hash} = load(file);
  check(hash === digest(record) && record.requestHash === requestHash && record.manifestHash === manifestHash
    && record.started === claim.started && Date.parse(record.started) > preopenDeadline(request.date)
    && Date.parse(record.finished) >= Date.parse(record.started) && Date.parse(record.finished) <= Date.now()
    && Date.parse(record.finished)-Date.parse(record.started) <= 45000
    && validOpinion(record.opinion,request.evidence),'INVALID_SAVED_OPINION');
  return record.opinion.action;
}

// The CLI only prepares the private ledger. A separately reviewed host may inject a
// paper-only opinion function after reviewing the exact TCP manifest. No automatic retries.
export async function historicalTrial({snapshot,sha256,directory,transport='tcp'},approval) {
  check(digest(sessions.filter(d=>d>=dates[0] && d<=dates.at(-1))) === digest(dates),'CALENDAR_MISMATCH');
  check(['wire','tcp'].includes(transport) && /^[a-f0-9]{64}$/.test(sha256),'INVALID_PIN');
  if (!existsSync(directory)) mkdirSync(directory,{mode:0o700});
  const stat = lstatSync(directory);
  check(stat.isDirectory() && !(stat.mode & 0o077) && stat.uid === process.getuid(),'INVALID_DIRECTORY');
  const pin = {plan,sha256,transport};
  checkpoint(join(directory,'plan.json'),pin);
  const packets = await withReader({snapshot,sha256,transport},async config=>{
    const out = [];
    for (const date of dates) {
      const packet = await prepare(config,date);
      checkpoint(join(directory,date+'.json'),packet);
      out.push(packet);
    }
    return out;
  });
  const rows = packets.map(p=>p.row);
  const manifestHash = digest({pin,rows});
  const eligible = rows.filter(r=>r.requestHash).length;
  const manifest = {manifestHash,eligible,blindEligible:0,rows};
  const manifestFile = join(directory,'manifest.json');
  if (approval) check(transport === 'tcp' && existsSync(manifestFile) && approval.manifestHash === manifestHash
    && typeof approval.decide === 'function' && approval.maxCalls === eligible,'UNREVIEWED_MANIFEST');
  checkpoint(manifestFile,manifest);
  if (approval) {
    for (const {row,request} of packets) {
      if (request) row.action = await opinion(join(directory,row.date+'.opinion'),request,manifestHash,approval.decide);
    }
  }
  return manifest;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [snapshot,sha256,directory,transport] = process.argv.slice(2);
    check(process.argv.length === 6,'USAGE: snapshot sha256 private-directory tcp|wire');
    const result = await historicalTrial({snapshot,sha256,directory,transport});
    console.log(JSON.stringify(result,null,2));
  } catch (e) {
    console.error(e instanceof PaperError ? e.message : 'HISTORY_FAILED');
    process.exitCode = 1;
  }
}
