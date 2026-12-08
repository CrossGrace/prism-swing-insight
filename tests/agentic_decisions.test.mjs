import assert from 'node:assert/strict';
import {test} from 'node:test';
import {agentReplay, validAgentDecision} from '../dashboard/swing/policy-lab/runtime/agentic-decisions.mjs';
import {POINT_A} from '../dashboard/swing/policy-lab/runtime/point-a.mjs';
import {createRun} from '../netlify/functions/simulation-runs.mjs';
import {DECISIONS, generateAgentDecision} from '../tools/agent_daily_decisions.mjs';
import {ARCHIVE, MACRO, REPORTS} from '../tools/market_intelligence_store.mjs';

const ticker = '010060';
const day = '2026-12-07';
const nextDay = '2026-12-08';
const knownAt = '2026-12-07T08:30:00+09:00';
const captured = '2026-12-07T10:00:00+09:00';
const known = {id: 'archive:prior', availableAt: knownAt, reconstructed: true};
const opinion = {action: 'WAIT', market: '둔화', sector: '약세', company: '제한', rationale: '변동성', evidence_ids: [known.id]};
const retrospective = {ticker, target_date: day, mode: 'retrospective', version: 'A1',
  model: 'gpt-6-luna', effort: 'max', as_of: '2026-12-07T08:59:59.999+09:00',
  completed_at: captured, opinion, evidence: [known]};

test('A1 admits only the selected version, ticker, mode and pre-open evidence', () => {
  assert.equal(validAgentDecision(retrospective, ticker, 'retrospective'), true);
  assert.equal(validAgentDecision(retrospective, '010120', 'retrospective'), false);
  assert.equal(validAgentDecision(retrospective, ticker, 'observed'), false);
  const observed = {...retrospective, mode: 'observed', completed_at: retrospective.as_of};
  assert.equal(validAgentDecision(observed, ticker, 'observed'), false);
  assert.equal(validAgentDecision({...observed, evidence: [{...known, reconstructed: false}]}, ticker, 'observed'), true);
  assert.equal(validAgentDecision({...retrospective, evidence: [{...known, availableAt: captured}]}, ticker, 'retrospective'), false);
  const replay = agentReplay(ticker, [{date: day}, {date: nextDay}], 'retrospective', [retrospective]);
  assert.deepEqual(replay.missing, [nextDay]);
  assert.equal(replay.buy(day, 539), null);
  assert.equal(replay.buy(day, 540)?.action, 'PAUSE');
  assert.equal(replay.buy(nextDay, 540), null);
});

test('retrospective generation freezes archived input and reuses the immutable daily record', async () => {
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
      assert.deepEqual(evidence.map(item => item.id), [known.id]);
      assert.equal(body.reasoning.effort, 'max');
      return Response.json({status: 'completed', output: [{content: [{type: 'output_text', text: JSON.stringify(opinion)}]}]});
    }};
  assert.deepEqual((await generateAgentDecision(args)).opinion, opinion);
  assert.deepEqual(await generateAgentDecision({...args, key: ''}), saved);
  assert.equal(modelCalls, 1);
});

test('A1 provider failures retain a safe diagnostic without exposing provider text', async () => {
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

test('Policy total runs A1 OFF and ON on the same bars and preserves missing dates', () => {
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
  assert.ok(!on.events.some(event => event.date === day && event.side === 'buy'));
  assert.deepEqual(on.agentComparison.blockedDays, [day]);
  assert.deepEqual(on.agentComparison.missing, [nextDay]);
  assert.equal(on.agentComparison.off.net, plain.metrics.liquidatedNet);
  assert.equal(on.agentComparison.on.net, on.metrics.liquidatedNet);
  assert.throws(() => createRun(source, input, undefined, []), /A1 판단이 없습니다/);
});
