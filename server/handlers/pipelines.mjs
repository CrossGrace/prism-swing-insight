import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {join} from 'node:path';
import {missingReference} from '../../dashboard/swing/gui/model.mjs';
import {swingHealth} from './swing-health.mjs';
import {registry} from './watch-summary.mjs';

const execute = promisify(execFile);

export const groups = [['pre','장 시작 전','00:00'],['day','장중','08:45'],['close','장 마감 뒤','15:00'],
  ['night','밤과 주말','17:40'],['backup','백업','00:00'],['loop','하루 내내 되풀이','00:00']];

// The one table of jobs: page id, systemd service, name, purpose, what a failure means for the money.
// Schedules come from the installed timers. An enabled timer without a row here is shown as unnamed.
// order: sends real orders. session: does nothing on a closed day. side: paper or reference work, shown folded.
// windows: no timer here, the Windows scheduler starts it at this time on weekdays.
const noOrder = '주문에는 영향이 없습니다. ';
export const jobs = [
  ['pre','indices','swing-indices','미국 지수 종가','S&P 500·나스닥·변동성 지수를 받아 아침 판단에 넣습니다.',
    '주문은 그대로 됩니다. 아침 판단이 하루 늦은 미국 지수를 볼 수 있습니다.'],
  ['pre','collect','agent-reference-refresh','장전 자료 수집','밤사이 해외 시장, 일정, OCI 기업 자료를 모읍니다.',
    'OCI 기업 자료까지 빠지면 사전점검에서 걸려 그날은 OCI홀딩스를 새로 사지 않습니다. 이미 산 주식은 계속 관리합니다.',{windows:'08:10',session:true}],
  ['pre','r5','oci-r5','아침 AI 판단','AI가 오늘 실전 종목을 살 가격을 정합니다.',
    '계획이 없는 종목은 그날 새로 사지 않습니다. 이미 산 주식은 계속 관리합니다.',{session:true}],
  ['pre','verify','agent-reference-verify','장전 자료 검증','모은 자료가 오늘 것인지, 빠진 것이 없는지 확인합니다.',
    'OCI 기업 자료를 확인하지 못하면 그날은 OCI홀딩스를 새로 사지 않습니다. 이미 산 주식은 계속 관리합니다.',{windows:'08:35',session:true}],
  ['pre','preflight','oci-preflight','주문 전 사전점검','잔고, 승인, 시세, 오늘 계획을 확인하고 매수를 허락합니다.',
    '통과하지 못한 종목은 그날 새로 사지 않습니다. 이미 산 주식은 계속 관리합니다.',{session:true}],
  ['pre','slPlan','paper-morning@005850','에스엘 모의 판단','모의투자에 쓸 오늘 계획을 만듭니다. 위험하다고 답하면 실전도 에스엘을 새로 사지 않습니다.',
    '주문은 그대로 됩니다. 모의투자가 하루 쉬고, 이 답으로 새 매수를 막는 확인도 그날은 빠집니다.',{side:true,session:true}],
  ['pre','samsungPlan','paper-morning@005930','삼성전자 모의 판단','모의투자에 쓸 오늘 계획을 만듭니다.',noOrder+'모의투자만 하루 쉽니다.',{side:true,session:true}],
  ['pre','company','watch-company','에스엘 기업 자료','에스엘의 기업 소식과 재무 자료를 받습니다.',noOrder+'에스엘 참고 자료가 하루 늦어집니다.',{side:true,session:true}],
  ['pre','slCover','paper-cover@005850','에스엘 모의 판단 재확인','모의 판단이 빠졌으면 한 번 더 만듭니다.',noOrder,{side:true,session:true}],
  ['pre','samsungCover','paper-cover@005930','삼성전자 모의 판단 재확인','모의 판단이 빠졌으면 한 번 더 만듭니다.',noOrder,{side:true,session:true}],
  ['pre','ociCover','paper-cover@010060','OCI 모의 판단 재확인','모의 판단이 빠졌으면 한 번 더 만듭니다.',noOrder,{side:true,session:true}],
  ['pre','titles','kis-titles','뉴스 제목 수집','한국투자증권에서 종목 뉴스 제목을 받습니다. 참고용입니다.',noOrder+'그날 뉴스 제목이 비게 됩니다.',{side:true,session:true}],
  ['pre','decision','agent-reference-decision','OCI 모의 판단','모의투자에 쓸 오늘 계획을 웹 검색까지 해서 만듭니다. 위험하다고 답하면 실전도 OCI홀딩스를 새로 사지 않습니다.',
    '주문은 그대로 됩니다. 모의투자가 하루 쉬고, 이 답으로 새 매수를 막는 확인도 그날은 빠집니다.',{side:true,windows:'08:40',session:true}],
  ['pre','compare','kis-compare','뉴스를 넣은 모의 비교','뉴스 제목이 판단을 바꾸는지 따로 견줍니다.',noOrder+'비교 기록이 하루 빠집니다.',{side:true,session:true}],
  ['pre','final','watch@preopen','모의투자 최종 대조','시세와 모의 계획이 갖춰졌는지 확인합니다.',noOrder+'모의투자 결과를 믿기 전에 빠진 항목을 확인하십시오.',{side:true,session:true}],
  ['day','feed','oci-feed','실시간 시세 수신','실전 종목의 체결가와 호가를 장 마감까지 받습니다.',
    '시세가 끊긴 동안에는 사고파는 주문이 나가지 않습니다. 손절도 늦어질 수 있습니다.',{session:true}],
  ['day','dbfeed','db1-feed','시세를 DB1에 기록','실시간 시세와 수급을 연구용 기록으로 남깁니다.',noOrder+'멈춘 동안의 체결 기록이 DB1에서 빠집니다.',{weekday:true}],
  ['day','live','oci-live','실전 주문 실행기','정한 가격에 실제 돈으로 사고, 기한과 손절에 맞춰 팝니다.',
    '멈춰 있으면 사고파는 주문이 모두 나가지 않습니다. 증권사 앱에서 잔고와 미체결 주문을 확인하십시오.',{order:true,session:true}],
  ['day','sync','watch@sync','관심종목 시세 저장','관심종목의 일봉과 분봉을 채웁니다.',
    '다음 거래일 아침까지 전일 시세가 비어 있으면 그날은 새로 사지 않습니다.'],
  ['day','selected','selected-paper','모의투자 장부','종목마다 정한 방법으로 모의 매매를 계산합니다.',noOrder+'모의투자 결과가 늦게 바뀝니다.',{side:true,session:true}],
  ['close','report','oci-report','마감 보고','그날의 실제 주문 기록을 정리하고 맞는지 확인합니다.',
    '이미 끝난 주문은 바뀌지 않습니다. 현황 화면에서 잔고와 미체결 주문을 확인하십시오.',{session:true}],
  ['close','flows','oci-flows','수급 저장','외국인, 기관, 프로그램이 사고판 양을 저장합니다.',noOrder+'그날 수급이 화면과 연구 자료에서 빠집니다.',{session:true}],
  ['close','db1close','db1-close','DB1 종가 확정','OCI 종가를 증권사 자료와 대조해 DB1에 저장합니다.',noOrder+'차트와 연구 자료의 마지막 종가가 늦어집니다.'],
  ['close','archive','swing-archive','OCI 차트 갱신','저장한 시세를 차트에 옮깁니다.',noOrder+'차트의 마지막 날이 늦어집니다.'],
  ['close','bars','kis-research','연구 종목 분봉 저장','SK하이닉스, 한화솔루션, 현대모비스의 시세를 저장합니다.',noOrder+'다음 실행 때 빠진 날을 다시 받습니다.'],
  ['close','lab','policy-lab','매매 방법 모의 비교','여러 매매 방법을 같은 시세로 나란히 계산합니다.',noOrder+'비교 결과가 하루 늦어집니다.'],
  ['night','gather','db1-gather','DB1 자료 모으기','미국 지수, 뉴스 제목, AI 판단을 DB1 한곳에 옮깁니다.',noOrder+'원래 파일은 남아 있고 다음 실행 때 다시 옮깁니다.'],
  ['night','filings','company-filings','공시·실적 수집','관심종목의 공시와 실적을 무료 전자공시에서 받습니다.',noOrder+'새 공시가 화면에 늦게 나타납니다.'],
  ['night','symbolDays','symbol-days','하루 요약','종목마다 그날의 자료를 한 줄로 모읍니다.',noOrder+'하루 요약 표의 마지막 날이 늦어집니다.'],
  ['night','evening','swing-evening','야간 연구','분봉을 보관하고 매매 방법을 과거 가격으로 시험합니다.',noOrder+'연구 결과가 하루 늦어집니다.',{side:true,session:true}],
  ['backup','backup','watch@backup','매일 백업','시세와 판단 자료를 복사하고 되살리는 시험까지 합니다.',noOrder+'이 상태에서 PC가 고장 나면 마지막 백업 뒤의 자료를 잃습니다.'],
  ['backup','offsite','offsite-backup','D드라이브 사본','백업을 다른 디스크에 한 벌 더 둡니다.',noOrder+'C드라이브가 고장 나면 마지막 사본까지만 되살릴 수 있습니다.'],
  ['loop','fred','display-fred','미국 경제 지표','금리, 환율, 물가를 한 시간마다 확인합니다.','주문은 그대로 됩니다. 여러 날 멈추면 아침 판단이 미국 자료 없이 진행됩니다.'],
  ['loop','monitor','oci-monitor','매매 감시','시세나 실행기가 멈추면 휴대폰으로 알립니다.','주문은 그대로 됩니다. 문제가 생겨도 휴대폰 알림이 오지 않을 수 있습니다.',{session:true}],
  ['loop','health','swing-health','시스템 점검','화면 맨 위의 시스템 상태를 새로 확인합니다.',noOrder+'화면의 시스템 상태가 예전 것일 수 있습니다.'],
  ['loop','aiWatch','ai-watch','AI 알림','문제가 생기면 쉬운 말로 풀어 알려 줍니다.',noOrder+'기본 알림은 매매 감시가 따로 보냅니다.'],
  ['loop','memory','memory-monitor','메모리 기록','PC의 메모리 사용량을 기록합니다.',noOrder,{side:true}],
].map(([group,id,unit,name,purpose,impact,options])=>({group,id,unit:'prism-'+unit+'.service',name,purpose,impact:impact.trim(),...options}));
// Instances such as paper-cover@005850 share a file name with their timer. The watch@ jobs do not.
const timerOf = unit => unit.replace('watch@','watch-').replace('.service','.timer');

// Only these words of a job's output are ever read, and only the sentences beside them leave the server.
const words = {
  CLOSED:['skip'], GO:['ok','점검을 모두 통과했습니다.'], NO_GO:['warn','점검을 통과하지 못했습니다.'],
  ALLOW:['ok','오늘 살 계획을 만들었습니다.'], WAIT:['ok','오늘은 새로 사지 않는 계획입니다.'],
  NO_PLAN:['fail','AI 답이 모자라 오늘 계획을 만들지 못했습니다.'], FAILED:['fail','작업이 오류로 끝났습니다.'],
  PARTIAL:['warn','자료 일부가 빠졌습니다.'], HOLD:['warn','준비 조건 일부를 통과하지 못했습니다.'],
  MISSING:['warn','일부 종목의 모의 장부를 계산하지 못했습니다.'], REVIEW:['warn','주문 기록에 확인할 내용이 있습니다.'],
  CLOSE_PRICE_MISMATCH:['warn','증권사 종가와 체결 종가가 달라 저장하지 않았습니다.'],
  CLOSE_MISMATCH:['warn','증권사 종가와 체결 종가가 달라 저장하지 않았습니다.'],
  WAITING_NEXT_SESSION:['ok','시간외 거래가 정리되는 다음 거래일 아침에 저장합니다.'],
  LAB_WAITING:['wait','분봉이 모자라 멈췄습니다. 다음 실행에서 이어 계산합니다.'],
  BACKUP_VERIFIED:['ok','되살리는 시험까지 통과했습니다.'], COPY_VERIFIED:['ok','사본이 원본과 같은지 확인했습니다.'],
};
// One line of the price sync: which finished minutes KIS did not return for a symbol, and whether the rest is complete.
const symbols = {'010060':'OCI홀딩스','005850':'에스엘','005930':'삼성전자','010120':'LS ELECTRIC'};
function priceRow(text) {
  try {
    const {symbol,status,daily,minute} = JSON.parse(text), holes = Object.entries(minute.gapDays);
    if (!Object.hasOwn(symbols,symbol) || !isDay(daily.expected) || !holes.every(([day,n])=>isDay(day) && Number.isSafeInteger(n) && n>0)) return null;
    return {symbol,expected:daily.expected,holes,close:daily.closeVerified===true,complete:status==='READY' ||
      status==='PARTIAL' && daily.through===daily.expected && daily.gaps.length===0 && daily.sma121>0 && isDay(minute.through)};
  } catch { return null; }
}
// One line of the policy comparison, a row for each symbol. Bars that are late are no failure, a reason is.
function labWaits(text) {
  try {
    const rows = JSON.parse(text);
    return rows.some(r=>r.status==='WAITING') && rows.every(r=>['OK','WAITING'].includes(r.status) && r.reason===null);
  } catch { return false; }
}
function word(text) {
  if (text.startsWith('[{')) return labWaits(text) ? 'LAB_WAITING' : null;
  if (text.startsWith('{')) { try { return JSON.parse(text).status; } catch { return null; } }
  if (/^\d{4}-\d\d-\d\d KRX closed$/.test(text)) return 'CLOSED';
  if (/^\d{4}-\d\d-\d\d no plan\b/.test(text)) return 'NO_PLAN';
  return text.match(/^(?:\d{4}-\d\d-\d\d )?(?:(?:collect|verify|decision|DB1_CLOSE_FAILED) )?([A-Z_]+)(?: \w+Error)?$/)?.[1]
    ?? text.match(/^(BACKUP_VERIFIED|COPY_VERIFIED) \d{8}-\d{6}\b/)?.[1];
}

const kst = ms => new Date(ms+32400000).toISOString().slice(0,19);
const ms = local => Date.parse(local+'+09:00');
const weekday = day => (new Date(day+'T00:00:00Z').getUTCDay()+6)%7;
const isDay = text => /^\d{4}-\d\d-\d\d$/.test(text);
const addDays = (day,n) => new Date(Date.parse(day+'T00:00:00Z')+n*86400000).toISOString().slice(0,10);
const unix = text => /^@\d+$/.test(text??'') ? Number(text.slice(1))*1000 : null;

const event = {'7d4958e842da4a758f6c1cdc7b36dcc5':'start','39f53479d3a045ac8e11786248231fbf':'done',
  'd9b373ed55a64feb8242e02dbe79a49c':'failed','be02cf6855d2428ba40df7e9d022f03d':'failed',
  'ae8f7b866b0347b9af31fe1c80b127c0':'usage','98e322203f7a4ed290d09fe03c09fe15':'exit',
  '0e4284a0caca4bfc81c0bb6786972673':'skipped'};
export function parseJournal(entries) {
  const runs = {};
  for (const e of entries) {
    const at = Math.floor(Number(e.__REALTIME_TIMESTAMP)/1000), text = e.MESSAGE;
    if (!(at>0 && at<9e12) || typeof text!=='string') continue;
    // Lifecycle records come from the user manager itself. A job cannot write them.
    const kind = e.USER_UNIT && e._SYSTEMD_USER_UNIT==='init.scope' ? event[e.MESSAGE_ID] : null;
    const list = runs[e.USER_UNIT || e._SYSTEMD_USER_UNIT] ??= [];
    if (kind==='start') { list.push({at,end:null,words:[]}); continue; }
    const run = list.at(-1);
    if (!run) continue;
    if (kind==='failed') { run.failed = true; run.end ??= at; }
    else if (kind==='skipped') { run.skipped = true; run.end = at; }
    // A long-running service logs "Started" with the same id as "Finished". Only the latter is an end.
    else if (kind==='usage' || kind==='done' && text.startsWith('Finished')) run.end ??= at;
    else if (kind==='exit') run.code = Number(text.match(/status=(\d{1,3})\//)?.[1] ?? NaN);
    else if (!e.USER_UNIT) {
      const row = priceRow(text);
      if (row) { (run.prices ??= {})[row.symbol] = row; continue; }
      // Both morning steps name the absent parts behind the result. The check can also miss parts that trading needs: no names then.
      const lost = text.match(/^\d{4}-\d\d-\d\d (collect|verify) PARTIAL((?: +[A-Z][A-Z0-9.]*(?:\/[a-z]+)?)+)$/);
      if (lost?.[1]==='collect') run.missing = lost[2].trim().split(/ +/);
      const found = lost ? 'PARTIAL' : word(text);
      if (!Object.hasOwn(words,found??'')) continue;
      // The preflight repeats until the open. Its last answer counts.
      run.words = run.words.filter(w=>w!==found && !(['GO','NO_GO'].includes(w) && ['GO','NO_GO'].includes(found)));
      run.words.push(found);
    }
  }
  return runs;
}

// The sync asks KIS again on every later day, and between 12/20 and 12/25 none of 46 days with holes was filled that way. So a
// hole of the last three weekdays is news, and an older one stays and is only named. Today's come and go until the close.
function priceVerdict(run,latest,now,watched) {
  const rows = Object.values(run.prices ?? {}).filter(r=>watched.includes(r.symbol)), day = kst(run.at).slice(0,10), short = d => d.slice(5).replace('-','/');
  if (rows.length<watched.length) return ['ok','분봉의 빈칸이 몇 개인지 확인하지 못했습니다.'];
  const since = expected => { let from = expected; for (let n=2; n;) if (weekday(from = addDays(from,-1))<5) n--; return from; };
  const of = pick => rows.map(r=>[symbols[r.symbol],r.holes.filter(([d])=>pick(d,r))]).filter(([,holes])=>holes.length);
  const fresh = of((d,r)=>d<=r.expected && d>=since(r.expected)), old = of((d,r)=>d<since(r.expected));
  // The close of today is published late, while after-hours trading goes on.
  const open = rows.filter(r=>!r.close), waits = open.every(r=>r.expected===day) && (!latest || kst(now)<day+'T17');
  const bad = [rows.every(r=>r.complete) ? '' : '자료 일부가 빠졌습니다.',
    fresh.length ? '최근 분봉에 빈칸이 있습니다. '+fresh.map(([name,holes])=>name+' '+holes.map(([d,n])=>short(d)+' '+n+'분').join(', ')).join(', ')+'.' : '',
    open.length && !waits ? open.map(r=>symbols[r.symbol]).join(', ')+' 종가를 확인하지 못했습니다.' : ''].filter(Boolean);
  const notes = [open.length && waits && latest ? '오늘 종가는 시간외 거래가 끝난 뒤 확정합니다.' : '',
    of((d,r)=>d>r.expected).length ? '오늘 분봉의 빈칸은 다음 실행 때 다시 받습니다.' : '',
    old.length ? '예전 분봉의 빈칸 '+old.map(([name,holes])=>name+' '+holes.length+'일').join(', ')+'은 다시 받을 수 없습니다.' : ''].filter(Boolean);
  return [bad.length ? 'warn' : 'ok',[...bad,...notes].join(' ') || null];
}

// systemctl show: one block per unit. Repeated keys are joined, because a timer can hold several schedules.
export function parseShow(text) {
  const units = {};
  for (const block of text.split(/\n\s*\n/)) {
    const unit = {};
    for (const line of block.split('\n')) {
      const cut = line.indexOf('=');
      if (cut>0) (unit[line.slice(0,cut)] ??= []).push(line.slice(cut+1));
    }
    if (unit.Id) units[unit.Id[0]] = Object.fromEntries(Object.entries(unit).map(([k,v])=>[k,k.startsWith('Timers')?v:v[0]]));
  }
  return units;
}

const dayNames = ['Mon','Tue','Wed','Thu','Fri','Sat','Sun'];
function numbers(text, names) {
  if (!/^[\w,.]+$/.test(text)) return null;
  const out = text.split(',').flatMap(part=>{
    const [a,b=a] = part.split('..').map(x=>names?names.indexOf(x):Number(x));
    return a>=0 && b>=a && b<100 ? Array.from({length:b-a+1},(_,i)=>a+i) : [NaN];
  });
  return out.every(Number.isInteger) ? out : null;
}
const two = n => String(n).padStart(2,'0');
// "Mon..Fri *-*-* 09..16:04:00 Asia/Seoul" becomes weekdays and times. Anything unreadable stays unknown (null).
export function schedule(timer) {
  const every = [], specs = [];
  for (const row of timer.TimersMonotonic ?? []) {
    const m = row.match(/OnUnitActiveUSec=(\d+)(s|min|h) ;/);
    if (m) every.push(m[1]+{s:'초',min:'분',h:'시간'}[m[2]]);
  }
  for (const row of timer.TimersCalendar ?? []) {
    const m = row.match(/OnCalendar=(?:([A-Z][\w,.]*) )?\*-\*-\* ([^:]+):([^:]+):(\S+)(?: Asia\/Seoul)? ;/);
    if (!m) return null;
    if (/^\*$|\//.test(m[3])) { every.push((m[3].split('/')[1] ?? 1)+'분'); continue; }
    const days = m[1] ? numbers(m[1],dayNames) : [0,1,2,3,4,5,6];
    const hours = m[2]==='*' ? Array.from({length:24},(_,i)=>i) : numbers(m[2]), minutes = numbers(m[3]);
    if (!days || !hours || !minutes) return null;
    specs.push({days,hours,minutes,times:hours.flatMap(h=>minutes.map(n=>two(h)+':'+two(n)))});
  }
  if (every.length) return {every:every[0]+'마다',specs:[],label:every[0]+'마다'};
  const parts = new Map();
  for (const {days,hours,minutes,times} of specs) {
    const key = days.join()==='0,1,2,3,4' ? '평일' : days.length===7 ? '매일' : days.map(d=>'월화수목금토일'[d]).join('·');
    const hourly = hours.length>2 && minutes.length===1 && hours.every((h,i)=>!i||h===hours[i-1]+1);
    parts.set(key,[...(parts.get(key)??[]),...(hourly ? [times[0]+'~'+times.at(-1)+' 매시간'] : times)]);
  }
  return {every:null,specs,label:[...parts].map(([key,times])=>key+' '+times.sort().join(' · ')).join(', ')};
}

// A pure summary of what systemd and the journal said. `cal` is null when the trading day is not known.
export function dayTable({timers,services,runs,cal,since,now,watched=['010060','005850','005930']}) {
  const today = kst(now).slice(0,10), minute = kst(now).slice(11,16);
  const observed = new Set(Object.values(runs).flat().filter(r=>r.words.includes('CLOSED')).map(r=>kst(r.at).slice(0,10)));
  // true: no trading that day, false: trading day, null: not known.
  function closed(day) {
    if (weekday(day)>4 || observed.has(day)) return true;
    if (!cal) return null;
    if (day===cal.day) return !cal.open;
    return day>cal.previous && day<cal.next;
  }
  const known = new Set(jobs.map(j=>j.unit));
  const extra = Object.values(timers).filter(t=>!known.has(t.Unit) &&
      (t.UnitFileState==='enabled' || t.ActiveState==='active') && /^prism-[\w@.-]{1,80}\.service$/.test(t.Unit??''))
    .map(t=>({group:null,id:t.Unit.slice(6,-8),unit:t.Unit,name:'이름 없는 작업',purpose:'이 표에 아직 설명이 없는 작업입니다. 작업 이름은 '+t.Unit.slice(6,-8)+'입니다.',
      impact:'무슨 일을 하는 작업인지 확인이 필요합니다.'}));

  function view(job) {
    const timer = job.windows ? null : Object.values(timers).find(t=>t.Unit===job.unit);
    const plan = job.windows ? {every:null,label:'평일 '+job.windows,specs:[{days:[0,1,2,3,4],times:[job.windows]}]}
      : timer ? schedule(timer) : null;
    const active = job.windows || timer?.ActiveState==='active';
    const service = services[job.unit] ?? {};
    const gated = /^prism-(oci|kis)-/.test(job.unit);
    const slots = day => (plan?.specs??[]).flatMap(s=>s.days.includes(weekday(day))?s.times:[]).sort();

    const list = (runs[job.unit]??[]).map(r=>({...r}));
    const start = unix(service.ExecMainStartTimestamp);
    let last = list.at(-1), live = false;
    if (start && (!last || start>last.at+60000)) list.push(last={at:start,end:null,words:[]});
    if (last && start && start>=last.at-1000) {
      live = true;
      last.end ??= unix(service.ExecMainExitTimestamp);
      last.failed ||= service.Result!=='success';
      last.code ??= Number(service.ExecMainStatus);
      last.result = service.Result;
    }
    const running = !!last && !last.end && ['active','activating','deactivating','reloading'].includes(service.ActiveState);
    const verdict = (run,latest) => {
      const at = kst(run.at), end = run.end ? kst(run.end) : null;
      const out = (state,reason=null) => ({at,end,state,reason});
      if (latest && running) return out('running');
      const said = run.words.map(w=>words[w]);
      const bad = said.find(w=>w[0]==='fail') ?? said.find(w=>w[0]==='warn');
      if (run.skipped) return out('warn','설치된 프로그램이 승인한 것과 달라 실행하지 않았습니다.');
      if (bad===words.PARTIAL && run.missing) return out('warn',missingReference(run.missing));
      if (bad) return out(...bad);
      if (job.id==='lab' && run.code===6 && run.words.includes('LAB_WAITING')) return out(...words.LAB_WAITING);
      if (run.failed) return out('fail',['timeout','watchdog'].includes(run.result) ? '정해진 시간 안에 끝나지 않아 멈췄습니다.'
        : gated && run.code===6 ? '시작 조건을 통과하지 못해 실행하지 않았습니다.'
        : '오류로 끝났습니다.'+(run.code>0 ? ' 종료 코드는 '+run.code+'입니다.' : '')+
          (latest && service.SubState==='auto-restart' ? ' 잠시 뒤 스스로 다시 합니다.' : ''));
      if (run.words.includes('CLOSED') || job.session && closed(at.slice(0,10))) return out('skip');
      // Without an end record the manager must have watched the whole run, or the PC may have stopped in between.
      if (!run.end && !(latest ? live : since && since<=run.at)) return out('warn','끝난 기록이 없습니다. 실행 중에 PC가 꺼졌을 수 있습니다.');
      return job.id==='sync' ? out(...priceVerdict(run,latest,now,watched)) : out('ok',said.find(w=>w[1])?.[1]);
    };
    const all = list.map((run,i)=>verdict(run,i===list.length-1));
    const real = all.filter(r=>r.state!=='skip'), result = real.at(-1);

    // The last time it was due in the past week, three minutes of grace included.
    let due = null;
    for (let i=0; i<7 && !due && active; i++) {
      const day = addDays(today,-i);
      if (job.session && closed(day)!==false) continue;
      const time = slots(day).findLast(t=>i || ms(day+'T'+t+':00')<=now-180000);
      if (time) due = ms(day+'T'+time+':00');
    }
    const installed = job.windows ? 0 : unix(timer?.ActiveEnterTimestamp) ?? Infinity;
    // Due before the timer was switched on counts only when the PC started later than that and the job is not new.
    // A run that began early, after a restart of the PC, covers the time itself.
    const missed = due && !list.some(r=>r.at<due && r.end>=due) && (list.at(-1)?.at??0)<due-60000 && !running && (due>=installed || list.length && since>due);

    const systemNext = Math.min(...(timer?.TimersCalendar??[]).map(r=>unix(r.match(/next_elapse=(@\d+)/)?.[1]) ?? Infinity));
    let next = Number.isFinite(systemNext) ? kst(systemNext) : null;
    if (!next || job.session && closed(next.slice(0,10))) {
      next = null;
      for (let i=0; i<14 && !next && active; i++) {
        const day = addDays(today,i);
        if (job.session && closed(day)) continue;
        const time = slots(day).find(t=>i || t>minute);
        if (time) next = day+'T'+time+':00';
      }
    }
    let {state,reason} = result ?? {state:all.length ? 'skip' : 'never',reason:null};
    if (!active) [state,reason] = timer?.UnitFileState==='enabled' ? ['warn','예약이 켜져 있지만 멈춰 있습니다.']
      : job.order ? ['warn','예약이 꺼져 있어 주문하지 않습니다.'] : [timer?.LoadState==='loaded' ? 'off' : 'absent',null];
    else if (missed) [state,reason] = ['warn',kst(due).slice(5,16).replace('T',' ')+'에 시작한 기록이 없습니다.'];
    const from = groups.find(g=>g[0]===job.group)?.[2] ?? '00:00';
    const times = [...new Set((plan?.specs??[]).flatMap(s=>s.times))].sort();
    return {id:job.id,group:job.group,name:job.name,purpose:job.purpose,impact:job.impact,order:!!job.order,side:!!job.side,
      windows:!!job.windows,unit:job.unit.slice(6,-8),schedule:plan?.label ?? null,every:plan?.every ?? null,
      time:times.find(t=>t>=from) ?? times[0] ?? null,state,reason,at:result?.at ?? null,end:result?.end ?? null,
      next:plan?.every ? null : next,rests:!!job.session && closed(today)===true,
      // Started on every weekday. On a closed one it only waits, because no price arrives.
      idle:!!job.weekday && closed(today)===true && state==='running',runs:real.slice(-5).reverse()};
  }
  // The morning jobs of a stock that left the watchlist go once their timers are off. One that is still on stays in view.
  const rows = [...jobs,...extra].map(view).filter(r=>!['off','absent'].includes(r.state) || !/@\d{6}$/.test(r.unit) || watched.includes(r.unit.slice(-6)));
  const order = r => (r.side?1:0)+(r.time??'99');
  return {at:kst(now),day:today,open:closed(today)===null ? null : !closed(today),nextDay:cal?.next ?? null,
    groups:[...groups,[null,'이름 없는 작업']].map(([id,name])=>({name,jobs:rows.filter(r=>r.group===id).sort((a,b)=>order(a).localeCompare(order(b)))}))
      .filter(g=>g.jobs.length)};
}

async function command(name,args) {
  const {stdout} = await execute('/usr/bin/'+name,['--user','--no-pager',...args],{
    timeout:3500,maxBuffer:12*1024*1024,env:{LC_ALL:'C',TZ:'Asia/Seoul',XDG_RUNTIME_DIR:'/run/user/'+process.getuid()},
  });
  return stdout;
}
const show = (units,properties) => command('systemctl',['show',...units,'--timestamp=unix','-p',['Id',...properties].join()]).then(parseShow);

export async function inspectPipelines(root) {
  const now = Date.now(), day = kst(now).slice(0,10), issues = [];
  const attempt = (id,promise,empty) => promise.catch(()=>{issues.push(id);return empty;});
  const [timers,manager,health,watched] = await Promise.all([
    show([...new Set(['prism-*.timer',...jobs.filter(j=>!j.windows).map(j=>timerOf(j.unit))])],
      ['Unit','LoadState','ActiveState','UnitFileState','ActiveEnterTimestamp','TimersCalendar','TimersMonotonic']),
    attempt('manager',command('systemctl',['show','--timestamp=unix','-p','UserspaceTimestamp']),''),
    swingHealth(join(root,'prism-swing-health')).catch(()=>({})),
    registry(join(root,'prism-watchlist')).then(rows=>rows.map(row=>row.ticker)).catch(()=>undefined),
  ]);
  const units = [...new Set([...jobs.map(j=>j.unit),...Object.values(timers).map(t=>t.Unit).filter(Boolean)])];
  // A job that repeats every few minutes would flood the journal query. Its service state is enough.
  const slow = units.filter(unit=>!Object.values(timers).some(t=>t.Unit===unit && schedule(t)?.every));
  const [services,runs] = await Promise.all([
    show(units,['ActiveState','SubState','Result','ExecMainStartTimestamp','ExecMainExitTimestamp','ExecMainStatus']),
    // Matches on exact fields are about ten times faster than -u. These jobs print long lists nobody reads here.
    attempt('journal',command('journalctl',['-o','json','--since','@'+Math.floor(ms(addDays(day,-7)+'T00:00:00')/1000),
      '--output-fields=USER_UNIT,_SYSTEMD_USER_UNIT,MESSAGE_ID,MESSAGE',
      ...slow.map(u=>'USER_UNIT='+u),...Object.keys(event).map(id=>'MESSAGE_ID='+id),'+',
      ...slow.filter(u=>!/evening|display-fred|indices|filings/.test(u)).map(u=>'_SYSTEMD_USER_UNIT='+u)])
      .then(text=>parseJournal(text.split('\n').filter(Boolean).map(line=>JSON.parse(line)))),{}),
  ]);
  const body = health.status===200 ? health.body : null;
  // The calendar of an old check still holds for its own day.
  const cal = body?.calendar?.day===day ? {...body.calendar,open:body.session} : null;
  return {...dayTable({timers,services,runs,cal,since:unix(manager.trim().split('=')[1]),now,watched}),issues};
}

let cache;
export function pipelineSnapshot(root) {
  if (!cache || cache.root!==root || Date.now()-cache.time>20000)
    cache = {root,time:Date.now(),promise:inspectPipelines(root)};
  return cache.promise;
}
