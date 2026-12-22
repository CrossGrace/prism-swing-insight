import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {AGENT_VERSION, LEGACY_AGENT_VERSION, agentActionLabel, agentReplay, validAgentDecision} from '../dashboard/swing/policy-lab/runtime/agentic-decisions.mjs';
import {POINT_A} from '../dashboard/swing/policy-lab/runtime/point-a.mjs';
import {createRun} from '../netlify/functions/simulation-runs.mjs';
import {DECISIONS, generateAgentDecision, publishedCompanyPolicyEvidence, readAgentDecisions} from '../tools/agent_daily_decisions.mjs';
import {ARCHIVE, MACRO, REPORTS} from '../tools/market_intelligence_store.mjs';

const ticker = '010060';
const day = '2026-12-07';
const nextDay = '2026-12-08';
const knownAt = '2026-12-07T08:30:00+09:00';
const captured = '2026-12-07T10:00:00+09:00';
const known = {id: 'archive:prior', availableAt: knownAt, reconstructed: true};
const opinion = {action: 'WAIT', market: '둔화', sector: '약세', company: '제한', rationale: '변동성', evidence_ids: [known.id]};
const retrospective = {ticker, target_date: day, mode: 'retrospective', version: AGENT_VERSION,
  model: 'gpt-6-luna', effort: 'max', as_of: '2026-12-07T08:59:59.999+09:00',
  completed_at: captured, opinion, evidence: [known]};

test('A1-v2 admits current records, preserves readable A1 records and treats WAIT as PointA policy keep', () => {
  assert.equal(validAgentDecision(retrospective, ticker, 'retrospective'), true);
  assert.equal(validAgentDecision(retrospective, '010120', 'retrospective'), false);
  assert.equal(validAgentDecision(retrospective, ticker, 'observed'), false);
  const legacy = {...retrospective, version: LEGACY_AGENT_VERSION};
  assert.equal(validAgentDecision(legacy, ticker, 'retrospective'), false);
  assert.equal(validAgentDecision(legacy, ticker, 'retrospective', LEGACY_AGENT_VERSION), true);
  assert.equal(agentActionLabel('WAIT', AGENT_VERSION), 'PointA 정책 유지');
  assert.equal(agentActionLabel('WAIT', LEGACY_AGENT_VERSION), '매수 보류');
  const observed = {...retrospective, mode: 'observed', completed_at: retrospective.as_of};
  assert.equal(validAgentDecision(observed, ticker, 'observed'), false);
  assert.equal(validAgentDecision({...observed, evidence: [{...known, reconstructed: false}]}, ticker, 'observed'), true);
  assert.equal(validAgentDecision({...retrospective, evidence: [{...known, availableAt: captured}]}, ticker, 'retrospective'), false);
  const replay = agentReplay(ticker, [{date: day}, {date: nextDay}], 'retrospective', [retrospective]);
  assert.deepEqual(replay.missing, [nextDay]);
  assert.equal(replay.buy(day, 539), null);
  assert.equal(replay.buy(day, 540), null);
  const avoidReplay = agentReplay(ticker, [{date: day}], 'retrospective', [{...retrospective,
    opinion: {...opinion, action: 'AVOID'}}]);
  assert.equal(avoidReplay.buy(day, 540)?.action, 'PAUSE');
  assert.equal(replay.buy(nextDay, 540), null);
});

test('versioned history keeps legacy A1 and A1-v2 rows readable without mixing them', async () => {
  const requests = [];
  const legacy = {...retrospective, version: LEGACY_AGENT_VERSION};
  const store = async (_table, query) => {
    requests.push(query.version);
    return query.version === 'eq.' + AGENT_VERSION ? [retrospective] : [legacy];
  };
  const rows = await readAgentDecisions(store, ticker, {versions: 'all', start: day, end: day, mode: 'retrospective'});
  assert.deepEqual(new Set(requests), new Set(['eq.' + AGENT_VERSION, 'eq.' + LEGACY_AGENT_VERSION]));
  assert.deepEqual(new Set(rows.map(row => row.version)), new Set([AGENT_VERSION, LEGACY_AGENT_VERSION]));
});

test('A1-v2 retrospective generation includes only already-published OCI Section 232 context and reuses the immutable record', async () => {
  let modelCalls = 0;
  let saved;
  const store = async (table, _query, options) => {
    if (table === DECISIONS && options?.method === 'POST') {
      saved = JSON.parse(options.body);
      return [saved];
    }
    if (table === DECISIONS) return saved ? [saved] : [];
    if (table === MACRO || table === REPORTS) return [];
    assert.equal(table, ARCHIVE);
    return [{observations: [
      {id: 'prior', series: 'SOLAR_DAILY', value: -1, availableAt: knownAt, observedAt: knownAt},
      {id: 'future', series: 'SOLAR_DAILY', value: -8, availableAt: captured, observedAt: captured},
    ]}];
  };
  const args = {ticker, date: day, mode: 'retrospective', store, key: 'fixture',
    clock: () => Date.parse(captured), fetcher: async (_url, options) => {
      modelCalls++;
      const body = JSON.parse(options.body);
      const {evidence} = JSON.parse(body.input);
      assert.ok(evidence.some(item => item.id === known.id));
      const section232 = evidence.find(item => item.id === 'company:OCI:section232:2026-11-16');
      assert.ok(section232);
      assert.ok(Date.parse(section232.availableAt) <= Date.parse(body.input ? JSON.parse(body.input).asOf : captured));
      const cbp232 = evidence.find(item => item.id === 'company:USCBP:section232:70580692');
      assert.ok(cbp232);
      assert.match(cbp232.text, /2026-12-04/);
      assert.equal(body.model, 'gpt-6.3-astra');
      assert.equal(body.reasoning.effort, 'low');
      return Response.json({status: 'completed', output: [{content: [{type: 'output_text', text: JSON.stringify(opinion)}]}]});
    }};
  assert.deepEqual((await generateAgentDecision(args)).opinion, opinion);
  assert.equal(saved.model, 'gpt-6.3-astra');
  assert.equal(saved.effort, 'low');
  assert.ok(validAgentDecision(saved,ticker,'retrospective'));
  assert.ok(!validAgentDecision({...saved,effort:'unknown'},ticker,'retrospective'));
  assert.deepEqual(await generateAgentDecision({...args, key: '', profile:{model:'gpt-6-luna',effort:'max'}}), saved);
  assert.equal(modelCalls, 1);
});

test('A1 sends the stored model and effort and never retries a bad preference with defaults',async t=>{
  const root=await mkdtemp(join(tmpdir(),'a1-settings-'));
  const previous=process.env.PRISM_WATCH_ROOT;
  process.env.PRISM_WATCH_ROOT=root;
  t.after(async ()=>{
    if(previous==null)delete process.env.PRISM_WATCH_ROOT;else process.env.PRISM_WATCH_ROOT=previous;
    await rm(root,{recursive:true,force:true});
  });
  const store=async(table,_query,options)=>{
    if (table===DECISIONS && options?.method==='POST') return [JSON.parse(options.body)];
    if (table!==ARCHIVE) return [];
    return [{observations:[{id:'prior',series:'SOLAR_DAILY',value:-1,availableAt:knownAt,observedAt:knownAt}]}];
  };
  let sent=0;
  const args={ticker,date:day,mode:'retrospective',store,key:'fixture',clock:()=>Date.parse(captured),
    fetcher:async (_,opts)=>{
      sent++;
      const request=JSON.parse(opts.body);
      assert.equal(request.model,'gpt-6-luna');
      assert.equal(request.reasoning.effort,'high');
      return Response.json({status:'completed',output:[{content:[{type:'output_text',text:JSON.stringify(opinion)}]}]});
    }};
  const path=join(root,'decision-model.json');
  await writeFile(path,JSON.stringify({model:'gpt-6-luna',effort:'high',revision:1}));
  const saved=await generateAgentDecision(args);
  assert.deepEqual([saved.model,saved.effort],['gpt-6-luna','high']);
  await writeFile(path,'{}');
  await assert.rejects(generateAgentDecision(args),{code:'MODEL_UNAVAILABLE'});
  assert.equal(sent,1);
  const own=join(root,'decision-model-010060.json');
  await writeFile(own,JSON.stringify({model:'gpt-6-luna',effort:'high',revision:2}));
  assert.equal((await generateAgentDecision(args)).model,'gpt-6-luna');
  assert.equal(sent,2);
  await writeFile(own,'{}');
  await assert.rejects(generateAgentDecision(args),{code:'MODEL_UNAVAILABLE'});
  assert.equal(sent,2);
});

test('CBP Section 232 implementation evidence is only available after its published timestamp', () => {
  assert.equal(publishedCompanyPolicyEvidence(ticker, '2026-12-03T23:59:59+09:00')
    .some(item => item.id === 'company:USCBP:section232:70580692'), false);
  assert.equal(publishedCompanyPolicyEvidence(ticker, '2026-12-04T08:59:59+09:00')
    .some(item => item.id === 'company:USCBP:section232:70580692'), true);
});

test('A1-v2 provider failures retain a safe diagnostic without exposing provider text', async () => {
  const store = async (table) => {
    if (table === DECISIONS || table === MACRO || table === REPORTS) return [];
    assert.equal(table, ARCHIVE);
    return [{observations: [
      {id: 'prior', series: 'SOLAR_DAILY', value: -1, availableAt: knownAt, observedAt: knownAt},
    ]}];
  };
  await assert.rejects(generateAgentDecision({ticker, date: day, mode: 'retrospective', store, key: 'fixture',
    clock: () => Date.parse(captured), fetcher: async () => Response.json({error: {message: 'private provider details'}}, {status: 401}),
  }), error => error.status === 502 && error.diagnostic === 'luna_http_401'
    && error.message.includes('OPENAI_API_KEY') && !error.message.includes('private provider details'));
});

test('Policy replay runs A1-v2 OFF and ON on the same bars and preserves missing dates', () => {
  const bars = Array.from({length: 17}, (_, index) => {
    const value = index < 14 ? 50000 : index === 14 ? 47200 : 47800;
    return ['09' + String(index).padStart(2, '0') + '00', value, value + 10, value - 10, value, 1000];
  });
  const source = {version: 1, ticker, validationStart: nextDay, sessions: [[day, bars], [nextDay, bars]]};
  const input = {policy: {...POINT_A.policy, agentMode: 'retrospective'}, initialCapital: 10_000_000,
    scope: 'all', start: day, end: nextDay};
  const plain = createRun(source, {...input, policy: POINT_A.policy}).result;
  const on = createRun(source, input, undefined, [retrospective]).result;
  assert.ok(plain.events.some(event => event.date === day && event.side === 'buy'));
  assert.ok(on.events.some(event => event.date === day && event.side === 'buy'));
  assert.deepEqual(on.agentComparison.blockedDays, []);
  assert.deepEqual(on.agentComparison.missing, [nextDay]);
  assert.equal(on.agentComparison.off.net, plain.metrics.liquidatedNet);
  assert.equal(on.agentComparison.on.net, on.metrics.liquidatedNet);
  assert.throws(() => createRun(source, input, undefined, []), /A1-v2 판단이 없습니다/);
});

test('A1-v2 AVOID blocks new buys in the replay while WAIT leaves PointA entries active', () => {
  const bars = Array.from({length: 17}, (_, index) => {
    const value = index < 14 ? 50000 : index === 14 ? 47200 : 47800;
    return ['09' + String(index).padStart(2, '0') + '00', value, value + 10, value - 10, value, 1000];
  });
  const source = {version: 1, ticker, validationStart: day, sessions: [
    ['2026-12-04', bars], [day, bars],
  ]};
  const input = {policy: {...POINT_A.policy, agentMode: 'retrospective'}, initialCapital: 10_000_000,
    scope: 'all', start: day, end: day};
  const avoid = {...retrospective, opinion: {...opinion, action: 'AVOID'}};
  const result = createRun(source, input, undefined, [avoid]).result;
  assert.ok(!result.events.some(event => event.date === day && event.side === 'buy'));
  assert.deepEqual(result.agentComparison.blockedDays, [day]);
});
