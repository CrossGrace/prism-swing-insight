import { registerHooks } from 'node:module';
import test from 'node:test';
import assert from 'node:assert/strict';
import { baseline, simulate, capital, R4 } from './core.mjs';
import { gate, rank, portfolio, comparePatterns, makePlans, validateFamily, developFamily } from './evaluation.mjs';
import { manifestBytes } from './evaluation-decisions.mjs';
import { readDecisions, prepare } from './evaluation-input.mjs';
import { sha, digest, consumeClaim, readFreeze, bindValidation, takeFreeze, matchProposal } from './evaluation-lock.mjs';
import { codes } from './archive.mjs';
import { patternV2Input } from './patterns.mjs';

const tickers = ['000660','009830','012330'];
const day = (date, drop = 9000) => ({
  date, sessionStartMinute: 900, continuousLast: 919, priorCompleteClose: 10000,
  missing: 0, gaps: [], bars: Array.from({length:20}, (_,i) => {
    const price = i === 1 ? drop : 10000;
    return {minute:900+i, low:price, high:price, close:price, open:price, volume:10000};
  }),
});
const book = (days) => tickers.map(ticker => ({
  ticker, days, features: days.map(() => ({vol:4, below:false})), scores:[],
}));

test('monthly choices use aggregate net, worst drawdown, closed trades and registration order', () => {
  const a = {net:5,dd:7,n:1};
  const b = {...a,dd:5};
  assert.equal(rank({}, R4, false), 'fixed10');
  assert.equal(rank({volatility:a,loss7:{...a,n:2},exposure60:b,day3:{...b,n:4}}, R4, false),'day3');
  assert.equal(rank({day3:a,volatility:a,overnight30:{...a,dd:11},loss7:{...a,n:0}}, R4, false),'volatility');
  assert.equal(rank({pattern:a,fixed6:{...a,net:1}}, R4, false),'fixed6');
  assert.equal(rank({pattern:a,fixed6:{...a,net:1}}, R4, true),'pattern');
});
test('stage two is ungraded under 30 or with incomplete random controls', () => {
  const controls = {n:200,p95:1};
  const result = {net:2,dd:10,n:30,withoutBest:1,regimes:{recovery:0,decline:1},
    symbols:Object.fromEntries(tickers.map(k => [k,{net:2}]))};
  const current = {...result, regimes:{recovery:1,decline:2}};
  const decide = (patch = {}, random = controls, doubleNet = 0) =>
    gate({...result,...patch},current,random,doubleNet);
  assert.equal(decide().status, 'PASS');
  assert.equal(decide({n:29,net:-4}).status, 'INDETERMINATE');
  assert.equal(decide({}, {...controls,n:199}).status,'INDETERMINATE');
  assert.equal(decide({}, controls, -0.01).status,'FAIL');
  for (const patch of [{net:1},{dd:10.01},{withoutBest:0},{regimes:{recovery:-0.01,decline:2}},
    {symbols:Object.fromEntries(tickers.map(k => [k,{net:1}]))}])
    assert.equal(decide(patch).status,'FAIL');
});
test('first-entry veto leaves additions intact and applies across intraday changes', () => {
  const days = [day('2026-08-11'),day('2026-08-12')];
  days[0].bars.forEach(b => {b.open=b.high=b.low=b.close=8980;});
  days[1].bars[0].low = 8800;
  const plans = days.map(d => baseline(d,R4));
  plans[1].blockEntry = true;
  const buys = simulate(days,plans,{trace:true}).events.filter(e => e.side === 'buy');
  assert(buys.some(e => e.date === days[1].date));
  assert.equal(simulate(days.slice(1),plans.slice(1),{trace:true}).events.length,0);
});

test('phase portfolio carries positions, removes one global winner, and resamples opening dates jointly', () => {
  const trades = [{opened:'2026-08-13',net:2,pnl:200},{opened:'2026-09-30',net:-1,pnl:-100}];
  const run = {net:10,dd:3,shares:1,trades,
    curve:[{date:'2026-09-30',equity:capital*1.25},{date:'2026-12-22',equity:capital*1.10}]};
  const runs = Object.fromEntries(tickers.map(k => [k,run]));
  const r = portfolio(runs);
  assert.equal(r.n,6);
  assert.equal(r.payoff,2);
  assert.equal(r.regimes.recovery,25);
  assert(Math.abs(r.regimes.decline+12) < 1e-9);
  assert.equal(r.withoutBest,10 - 100*200/(3*capital));
  assert.equal(r.clusterMeanPct.dates,2);
  assert.equal(r.clusterMeanPct.n,2000);
  assert.deepEqual(portfolio(runs),r);
  assert.throws(() => portfolio({...runs,[tickers[0]]:{...run,trades:[...trades,trades[0]]}}),/DUPLICATE/);
});

function decision(ticker,day) {
  return {ticker,day,version:1,stage:2,origin:'reconstructed',decisionEligible:false,model:'gpt-6-luna',
    effort:'max',inputVersion:'swing-blind-v2-e3-v2',receivedAt:'2026-12-22T17:20:00+09:00',
    inputHash:'1'.repeat(64),action:'ALLOW',arm:'price',cutoff:day+'T08:33:00+09:00',status:'OK'};
}
function evidence(tapes,rows,manifest=null,frozenSha='a'.repeat(40)) {
  if (!manifest) {
    const warmup = Array.from({length:61},(_,i) => ({priorCompleteClose:i ? 10000 : null,
      date:new Date(Date.UTC(2026,5,11+i)).toISOString().slice(0,10)}));
    for (const tape of tapes) tape.warmup = warmup;
    const sets = Object.fromEntries(tapes.map(t => [t.ticker,{validation:[...warmup,...t.days]}]));
    manifest = manifestBytes({stage:'validation',sets,inputHash:sha('i'),digest:sha('d')},frozenSha);
  }
  const {tapes:all} = JSON.parse(manifest),manifestHash = sha(manifest);
  for (const r of rows) {
    const prefix = all[r.ticker].filter(d => d.date <= r.day);
    const dates = prefix.slice(-62,-1).map(d => d.date);
    const closes = prefix.slice(-61).map(d => d.priorCompleteClose);
    Object.assign(r,{priceHash:digest([r.ticker,r.day,dates,closes]),manifestHash,frozenSha,
      inputHash:digest([r.ticker,r.day,r.arm]),newsHash:r.arm === 'price' ? null : sha('news')});
  }
  const expectedRows = JSON.stringify(rows.map(({ticker,day,arm,inputHash,newsHash}) =>
    ({ticker,day,arm,inputHash,newsHash})));
  return {manifest,manifestHash,frozenSha,expectedRows,expectedHash:sha(expectedRows)};
}
test('AI rows are bound to stage, date, ticker, version, origin and hash', t => {
  t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-12-23')});
  const d = '2026-08-11', k = tickers[0], sample = book([day(d)]), row = decision(k,d);
  const proof = evidence(sample,[row]);
  const read = rows => {
    const raw = JSON.stringify(rows);
    return readDecisions(sample,2,raw,sha(raw),proof).price.get(k+'/'+d);
  };
  assert.equal(read([row]),'ALLOW');
  assert.throws(() => read([row,row]),/EXPECTED_SCOPE/);
  assert.throws(() => readDecisions(sample,2,'[]',sha(' ')),/DECISIONS_CHANGED/);
  for (const change of [{ticker:codes[0]},{day:'2026-08-10'},{stage:1},{version:2},
    {origin:'receipt'},{decisionEligible:true},{arm:'new'},{cutoff:'2026-08-11T08:34:00+09:00'}])
    assert.throws(() => read([{...row,...change}]),/DECISION_SCOPE/);
  for (const change of [{status:'MISSING'},{receivedAt:null},{inputVersion:'future'},
    {effort:'low'},{model:'other'},{action:'BUY'},{receivedAt:'2001-01-01T09:00:00+09:00'},
    {receivedAt:'2999-01-01T09:00:00+09:00'}])
    assert.equal(read([{...row,...change}]),null);
  for (const change of [{inputHash:'1'.repeat(64)},{newsHash:sha('other')},{frozenSha:'b'.repeat(40)},
    {priceHash:sha('other')},{manifestHash:sha('other')}])
    assert.throws(() => read([{...row,...change}]),/DECISION_BINDING/);
  sample[0].days[0].priorCompleteClose++;
  assert.throws(() => read([row]),/PRICE_MISMATCH/);
});

test('stage two replays fixed candidate, delays, costs, paired AI and 200 controls on invented candles', t => {
  t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-12-23')});
  const dates = ['2026-08-11','2026-08-12','2026-08-13','2026-09-29','2026-09-30','2026-10-01',
    '2026-10-02','2026-10-05','2026-12-22'];
  const tapes = book(dates.map((d,i) => day(d,i%3 ? 10000 : 8950)));
  for (const tape of tapes) tape.scores = dates.map((date,i) => ({
    at:900,entryMinute:901,close:10000,date,score:{status:'OK',targetPct:7,edge:i%2===0},
  }));
  const rows = tapes.flatMap(t => dates.map(date => decision(t.ticker,date)));
  rows.push({...rows[0],arm:'priceNews',action:'WAIT'});
  rows.push({...rows[0],arm:'maskedPriceNews',action:'ALLOW'});
  const proof = evidence(tapes,rows);
  const ai = readDecisions(tapes,2,JSON.stringify(rows),sha(JSON.stringify(rows)),proof);
  const result = validateFamily(tapes,R4,'fixed10',ai);
  assert.equal(result.verdict.status,'INDETERMINATE');
  assert.equal(result.randomControl.n,200);
  assert.equal(result.candidate.n,9);
  assert.equal(result.contribution.price.status,'RECONSTRUCTED');
  assert.equal(result.contribution.priceNews.status,'INDETERMINATE');
  assert.equal(result.contribution.priceNews.coverage.changed,1);
  assert.equal(result.contribution.maskedPriceNews.status,'INDETERMINATE');
  assert.equal(result.contribution.maskedPriceNews.coverage.newlyAllowed,1);
  assert(result.sensitivity.double.net < result.candidate.net);
  assert(result.sensitivity.tick3.net < result.sensitivity.tick1.net);
  assert.equal(result.pattern.pass,false);
  for (const delay of [0,12,30]) {
    const plans = makePlans(tapes[0],R4,'pattern',{delay});
    assert.equal(plans[0].changes[0].minute,901+delay);
    assert.equal(plans[0].changes[0].entryDip,6);
    assert.equal(result.pattern.checks[delay].shuffle.n,200);
  }
  tapes[0].scores[0].score.status='MISSING';
  assert.equal(comparePatterns(tapes,R4,result.controls).pass,false);
});

test('a future price cannot change this month choice, and first month uses the default', () => {
  const days = [day('2026-04-01',8950),day('2026-04-02'),day('2026-05-01')];
  const first = developFamily(book(days),R4).monthly;
  assert.equal(first[0].selected,'fixed10');
  days[2] = day('2026-05-01',7000);
  const second = developFamily(book(days),R4).monthly;
  assert.deepEqual(first[1].training,second[1].training);
  assert.equal(first[1].selected,second[1].selected);
  assert.deepEqual(first[1].trainThrough,Array(3).fill('2026-04-02'));
});

function source() {
  const rows = Array.from({length:61},(_,i) =>
    day(new Date(Date.UTC(2025,11,22+i)).toISOString().slice(0,10)));
  rows[0].priorCompleteClose = null;
  const sets = Object.fromEntries(codes.map(ticker => [ticker,{learn:[...rows,day('2026-07-08'),
    ...(ticker === '005930' ? [] : [day('2026-07-10')])]}]));
  const coverage = Object.fromEntries(codes.map(ticker => [ticker,{complete:true}]));
  const snapshot = {stage:'development',through:'2026-07-10',sets,coverage,decisionEligible:false};
  snapshot.input = patternV2Input(snapshot);
  snapshot.inputHash = sha(snapshot.input);
  snapshot.digest = sha('synthetic');
  const scores = JSON.stringify({version:'swing-pattern-output-v2',decisionEligible:false,
    stage:snapshot.stage,through:snapshot.through,inputHash:snapshot.inputHash,rows:[]});
  return {snapshot,artifacts:{scores,scoreHash:sha(scores)}};
}

test('preparation drops 61 sessions, rejects changed tapes and stops at unknown gaps', () => {
  const {snapshot,artifacts} = source();
  const result = prepare(snapshot,artifacts);
  assert.equal(result.status,'READY');
  assert.equal(result.book[0].days[0].date,'2026-07-08');
  const d = snapshot.sets[codes[0]].learn[61];
  d.bars[0].volume++;
  assert.throws(() => prepare(snapshot,artifacts),/INPUT_CHANGED/);
  d.bars.shift();
  d.missing = 1;
  d.gaps.push({minute:900,reason:'UNKNOWN'});
  assert.equal(prepare(snapshot,artifacts).status,'INDETERMINATE');
  assert.throws(() => prepare({...snapshot,stage:'holdout'},artifacts),/RESEARCH_LOCKED/);
});
test('phase two requires a separately pinned freeze, identical input, and registered candidates', () => {
  const {snapshot} = source();
  const selected = {R4:'pattern',S1:'fixed7'}, codeHash = sha('a');
  const raw = JSON.stringify({version:'swing-blind-v2',stage:'development',decisionEligible:false,
    resultHash:sha('b'),manifestHash:sha('m'),inputHash:snapshot.inputHash,digest:snapshot.digest,scoreHash:sha('c'),
    decisionHash:null,codeHash,selected});
  assert.deepEqual(readFreeze(raw,sha(raw),snapshot,codeHash).selected,selected);
  assert.throws(() => readFreeze(raw+' ',sha(raw),snapshot,codeHash),/FREEZE_CHANGED/);
  assert.throws(() => readFreeze(raw,sha(raw),{...snapshot,inputHash:sha(' ')},codeHash),/DEVELOPMENT_CHANGED/);
  assert.throws(() => readFreeze(raw,sha(raw),snapshot,sha('other')),/FREEZE_INVALID/);
  const corrupt = raw.replace('fixed7','fixed4');
  assert.throws(() => readFreeze(corrupt,sha(corrupt),snapshot,codeHash),/UNREGISTERED/);
  assert.throws(() => consumeClaim({},snapshot),/VALIDATION_LOCKED/);
});

test('a fabricated approval or edited candidate cannot bind a validation export', () => {
  const {snapshot} = source();
  const claim = {commit:'a'.repeat(40),hash:sha('a')};
  assert.throws(() => bindValidation(claim,snapshot),/VALIDATION_LOCKED/);
  assert.throws(() => takeFreeze(claim,snapshot),/VALIDATION_LOCKED/);
  const report = {version:'swing-blind-v2',stage:'development',decisionEligible:false,
    results:{R4:{selected:'loss7'},S1:{selected:'day3'}}};
  const freeze = {version:report.version,stage:report.stage,decisionEligible:false,
    selected:{R4:'loss7',S1:'day3'},resultHash:digest(report)};
  const proposal = () => ({...report,status:'PROPOSED',proposed:JSON.stringify(freeze)});
  matchProposal(proposal(),freeze);
  freeze.selected.R4='day3';
  assert.throws(() => matchProposal(proposal(),freeze),/SELECTION_CHANGED/);
});

test('all eligible signal slots are required and tied to Python targets and signal closes', () => {
  const {snapshot} = source();
  const rows = [];
  for (const ticker of codes) {
    for (const d of snapshot.sets[ticker].learn.slice(61)) {
      d.sessionStartMinute = 859;
      d.bars.unshift(...Array.from({length:41},(_,i) => ({...d.bars[0],minute:859+i})));
      for (const targetPct of [3,7]) rows.push({ticker,date:d.date,at:918,entryMinute:919,close:10000,
        score:{targetPct,version:'v2',days:10,baseDays:3,status:'OK',expectedNet:1,hitRate:0.6,
          baseRate:0.5,lift:0.1,lower:0.1,edge:true,decisionEligible:false}});
    }
  }
  snapshot.input = patternV2Input(snapshot);
  snapshot.inputHash = sha(snapshot.input);
  const run = () => {
    const scores = JSON.stringify({version:'swing-pattern-output-v2',stage:snapshot.stage,
      through:snapshot.through,inputHash:snapshot.inputHash,decisionEligible:false,rows});
    return prepare(snapshot,{scores,scoreHash:sha(scores)});
  };
  assert.equal(run().status,'READY');
  rows[0].close++;
  assert.throws(run,/SCORE_CONFLICT/);
  rows[0].close--;
  rows[0].score.edge = false;
  assert.throws(run,/SCORE_CONFLICT/);
  rows[0].score.edge = true;
  rows.pop();
  assert.throws(run,/SCORE_MISSING/);
});

test('offline phases consume one proposal and one bound snapshot with mocked Git, FS and reference', async t => {
  const url = name => new URL('./'+name,import.meta.url).href;
  const study = url('evaluation.mjs?synthetic'), lock = url('evaluation-lock.mjs?synthetic');
  const fixture = url('synthetic-io.mjs');
  const hooks = registerHooks({
    resolve(specifier,context,next) {
      if (specifier === fixture) return {shortCircuit:true,url:fixture};
      if ([study,lock].includes(context.parentURL)) {
        if (specifier === './evaluation-lock.mjs') return {shortCircuit:true,url:lock};
        if (['./reference.mjs','node:fs','node:child_process'].includes(specifier))
          return {shortCircuit:true,url:fixture};
      }
      return next(specifier,context);
    },
    load(name,context,next) {
      if (name === fixture) return {shortCircuit:true,format:'module',source:`
        export {parity} from './reference.mjs';
        export const state = {writes:0,checks:0};
        export function verify() { state.checks++; }
        export function readFileSync() { return 'synthetic'; }
        export function mkdirSync() {}
        export function writeFileSync(path,body,opts) {
          if (opts.flag !== 'wx' || state.writes++) throw Error('CONSUMED');
        }
        export function execFileSync(cmd, args) {
          if (args[0] === 'diff-tree') return 'docs/entry-quality-experiments/swing-blind-v2-freeze.json';
          if (args[0] === 'show') return state.committed;
          return '';
        }`};
      return next(name,context);
    },
  });
  t.after(() => hooks.deregister());
  const {evaluateV2,exportE3Input,compareSavedDecisions} = await import(study);
  const io = await import(fixture);
  const api = await import(lock);
  const {snapshot,artifacts} = source();
  const proposal = evaluateV2(snapshot,artifacts);
  assert.equal(proposal.status,'PROPOSED');
  io.state.committed = proposal.proposed;
  const claim = {proposal,hash:sha(proposal.proposed),commit:'a'.repeat(40)};
  assert.equal(api.consumeClaim(claim,snapshot),true);
  assert.equal(io.state.checks,2);
  assert.equal(io.state.writes,1);
  assert.throws(() => api.consumeClaim(claim,snapshot),/LOCKED/);

  const second = structuredClone(snapshot);
  second.stage = 'validation';
  second.through = '2026-12-22';
  const warmup = Array.from({length:90},(_,i) => new Date(Date.UTC(2026,4,13+i)))
    .filter(d => ![0,6].includes(d.getUTCDay())).map(d => d.toISOString().slice(0,10))
    .filter(d => !['2026-05-25','2026-06-03','2026-07-17'].includes(d));
  for (const ticker of tickers) {
    second.sets[ticker] = {validation:[...warmup,'2026-08-11','2026-09-30','2026-10-01','2026-12-22']
      .map(d => day(d))};
    second.coverage[ticker] = {complete:true};
  }
  second.input = patternV2Input(second);
  second.inputHash = sha(second.input);
  second.digest = digest(second.sets);
  const scores = JSON.stringify({...JSON.parse(artifacts.scores),stage:second.stage,
    through:second.through,inputHash:second.inputHash});
  const run = () => evaluateV2(second,{scores,scoreHash:sha(scores)},{claim});
  assert.throws(run,/LOCKED/);
  api.bindValidation(claim,second);
  assert.throws(() => api.bindValidation(claim,second),/LOCKED/);
  const validation = run();
  assert.equal(validation.status,'EVALUATED');
  assert.equal(validation.results.R4.name,proposal.results.R4.selected);
  assert.equal(validation.results.S1.name,proposal.results.S1.selected);
  assert.equal(validation.results.R4.verdict.status,'INDETERMINATE');
  assert.throws(run,/LOCKED/);
  const manifest = exportE3Input(second,validation);
  const data = JSON.parse(manifest);
  assert.equal(data.frozenSha,claim.commit);
  assert.deepEqual(Object.keys(data.tapes[tickers[0]][62]),['date','priorCompleteClose']);
  assert(!/bars|net|fills|score|signals|results/i.test(manifest.toString()));
  const rows = [decision(tickers[0],'2026-08-11')];
  const proof = evidence([],rows,manifest,claim.commit);
  const decisions = JSON.stringify(rows);
  const packet = {...proof,decisions,decisionHash:sha(decisions)};
  const compared = compareSavedDecisions(validation,digest(validation),packet);
  assert.equal(compared.promotionEligible,false);
  assert.equal(compared.scope,'DECISIONS_ONLY');
  assert.equal(compared.contribution.price.status,'INDETERMINATE');
  assert(!Object.hasOwn(compared,'candidate'));
  assert.throws(() => compareSavedDecisions(validation,sha('tamper'),packet),/REPORT_CHANGED/);
  assert.throws(() => compareSavedDecisions(validation,digest(validation),
    {...packet,manifest:manifest+' '}),/MANIFEST_CHANGED/);
  assert.throws(run,/LOCKED/);
  assert.throws(() => api.consumeClaim({...claim},snapshot),/CONSUMED/);
});

test('missing and non-integer trade counts are never evidence', () => {
  const result = {net:2,dd:10,n:30,withoutBest:1,regimes:{recovery:0,decline:1},
    symbols:Object.fromEntries(tickers.map(k => [k,{net:2}]))};
  for (const n of [undefined,NaN,Infinity,30.5,'30',null]) {
    assert.equal(gate({...result,n},result,{n:200,p95:1},0).status,'INDETERMINATE');
    assert.equal(rank({day3:{...result,n}},R4,false),'fixed10');
  }
  // v2 section 3 adopts the v1 monthly fallback after a failed top pattern.
  assert.equal(rank({pattern:{...result,net:8},downtrend:{...result,net:7},fixed6:result},R4,false),'fixed6');
});
test('unscored next slot withdraws an earlier edge, including no-trade and delayed signals', () => {
  const date = '2026-08-11';
  for (const status of ['MISSING','INSUFFICIENT','HALT_RECOVERY','OK']) {
    for (const delay of [0,12,30]) {
      const d = {...day(date),sessionStartMinute:540,bars:[]};
      for (let minute=540;minute<920;minute++) {
        if (minute===659 && status !== 'OK') continue;
        const px = minute >= 660+delay ? 9300 : 10000;
        d.bars.push({minute,open:px,high:px,low:px,close:px,volume:5000});
      }
      const tape = {...book([d])[0],scores:[
        {date,at:599,entryMinute:600,close:10000,score:{status:'OK',targetPct:7,edge:true}},
        {date,at:659,entryMinute:660,close:status==='OK'?10000:null,
          score:{status,targetPct:7,edge:status==='OK'?false:null}},
      ]};
      const plans = makePlans(tape,R4,'pattern',{delay});
      assert.deepEqual(plans[0].changes.map(c => [c.minute,c.entryDip]),[[600+delay,6],[660+delay,10]]);
      assert.equal(simulate([d],plans,{holdExit:'comparison',trace:true}).events.length,0);
      d.bars.at(-1).low = 8900;
      assert.equal(simulate([d],plans,{holdExit:'comparison',trace:true}).events[0].side,'buy');
    }
  }
});
test('matching the file digest alone cannot authenticate fabricated decisions', () => {
  const tapes = book([day('2026-08-11')]);
  const raw = JSON.stringify(tapes.map(t => ({...decision(t.ticker,t.days[0].date),receivedAt:'2001-01-01T00:00:00Z'})));
  const decisions = readDecisions(tapes,2,raw,sha(raw));
  assert.equal(validateFamily(tapes,R4,'fixed10',decisions).contribution.price.status,'INDETERMINATE');
});
