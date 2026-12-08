import assert from 'node:assert/strict';
import {test} from 'node:test';
import {POINT_A} from '../dashboard/swing/policy-lab/runtime/point-a.mjs';
import {AGENT_VERSION} from '../dashboard/swing/policy-lab/runtime/agentic-decisions.mjs';
import {LUNA_EFFORT, LUNA_MODEL} from '../dashboard/swing/policy-lab/runtime/v3-decisions.mjs';
import {DECISIONS, AgentDecisionError} from '../tools/agent_daily_decisions.mjs';
import {ARCHIVE, MACRO, REPORTS} from '../tools/market_intelligence_store.mjs';
import {adjustedPointAPolicy, compactPointAReviewJournal, generatePointAPolicyReview, POLICY_REVIEW_VERSION, POLICY_REVIEWS,
  pointAPolicyReviewVersion, readPointAPolicyReviews} from '../tools/agent_policy_reviews.mjs';

const now = Date.parse('2026-12-08T08:00:00Z');
const dates = ['2026-12-04', '2026-12-07'];

function decision(date) {
  const asOf = new Date(Date.parse(date + 'T08:50:00+09:00')).toISOString();
  return {ticker: '010060', target_date: date, version: AGENT_VERSION, mode: 'retrospective',
    model: LUNA_MODEL, effort: LUNA_EFFORT, as_of: asOf,
    completed_at: new Date(Date.parse(date + 'T09:05:00+09:00')).toISOString(),
    opinion: {action: 'ALLOW', market: '지수 보합', sector: '태양광 혼조', company: '종목 근거 제한',
      rationale: '장전 자료 기준', evidence_ids: ['source:' + date]},
    evidence: [{id: 'source:' + date, availableAt: asOf, kind: 'NASDAQ', value: 100}], usage: null};
}

function policyOpinion(action = 'KEEP') {
  return {action, buyAction: action, sellAction: action,
    market: '미국 지수 자료로 위험 선호를 판단했습니다.', sector: '태양광 자료는 혼조입니다.',
    company: '오늘 기업 브리핑에서 확정된 정책 변경은 없습니다.',
    rationale: '한 달 자료만으로 분할 비중 변경을 정당화하기 어렵습니다. PointA를 유지하고 새 자료를 더 모읍니다.',
    confidence: 'LOW', entryFactor: 1, spacingFactor: 1, weights: [...POINT_A.policy.weights],
    targetFactors: [1, 1, 1], evidence_ids: ['journal:2026-12-07', 'today:summary:2026-12-08:0']};
}

function makeStore({journal = dates.map(decision), opinion = policyOpinion(), missing = false} = {}) {
  let saved;
  const macro = {report_date: '2026-12-08', phase: 'late', captured_at: new Date(now - 60_000).toISOString(),
    available_at: new Date(now - 50_000).toISOString(), indicators: [{id: 'NASDAQ', label: '나스닥', value: 19000,
      unit: '포인트', status: 'current', observationDate: '2026-12-07', source: 'FRED',
      availableAt: new Date(now - 50_000).toISOString()}],
    executive_summary: {generatedAt: new Date(now - 50_000).toISOString(), items: [{text: '미국 기술주 지수 확인', sources: []}]}};
  const report = {ticker: '010060', report_date: '2026-12-08', phase: 'late',
    collected_at: new Date(now - 40_000).toISOString(), sections: [{id: 'markets', summary: '미국 시장 요약', sources: []}]};
  const store = async (table, query, options) => {
    if (table === POLICY_REVIEWS) {
      if (options) { saved = JSON.parse(options.body); return [saved]; }
      return saved ? [saved] : [];
    }
    if (table === ARCHIVE) return dates.map(report_date => ({report_date}));
    if (table === DECISIONS) return missing ? journal.slice(0, 1) : journal;
    if (table === MACRO) return [macro];
    if (table === REPORTS) return [report];
    assert.fail('Unexpected table ' + table);
  };
  return {store, get saved() {return saved;}, macro, report, setSaved(row) {saved = row;}};
}

test('PointA review versions are tied to the immutable baseline and reads are date scoped', async () => {
  const fake = makeStore();
  assert.match(pointAPolicyReviewVersion(), new RegExp('^' + POLICY_REVIEW_VERSION + ':[a-f0-9]{64}$'));
  const query = await readPointAPolicyReviews(fake.store, '010060', {date: '2026-12-08'});
  assert.deepEqual(query, []);
});

test('today review requires every archived daily journal entry before calling Luna', async () => {
  const fake = makeStore({missing: true});
  await assert.rejects(generatePointAPolicyReview({store: fake.store, key: 'test', ticker: '010060', clock: () => now,
    fetcher: async () => assert.fail('Luna must not run with incomplete journal coverage')}),
  error => error instanceof AgentDecisionError && error.status === 409 && /2026-12-07/.test(error.message));
});

test('today review stores current market evidence and a no-change PointA recommendation', async () => {
  const fake = makeStore();
  const opinion = policyOpinion();
  const row = await generatePointAPolicyReview({store: fake.store, key: 'test', ticker: '010060', clock: () => now,
    fetcher: async (url, options) => {
      assert.equal(url, 'https://api.openai.com/v1/responses');
      const body = JSON.parse(options.body);
      assert.equal(body.store, false);
      assert.equal(body.max_output_tokens, 8192);
      const input = JSON.parse(body.input);
      assert.equal(input.journal.length, 2);
      assert.ok(input.currentEvidence.some(item => item.id === 'today:company:markets'));
      assert.ok(input.currentEvidence.some(item => item.id === 'today:summary:2026-12-08:0'));
      assert.ok(input.currentEvidence.some(item => item.id === 'company:USCBP:section232:70580692'));
      return Response.json({status: 'completed', output: [{content: [{type: 'output_text', text: JSON.stringify(opinion)}]}], usage: {input_tokens: 123}});
    }});
  assert.equal(row.review_date, '2026-12-08');
  assert.equal(row.version, pointAPolicyReviewVersion());
  assert.equal(row.opinion.action, 'KEEP');
  assert.deepEqual(row.recommendation.weights, POINT_A.policy.weights);
  assert.deepEqual(row.recommendation.targets, POINT_A.policy.targets);
  assert.equal(row.evidence.some(item => item.id.startsWith('today:')), true);
  assert.deepEqual(fake.saved, row);
});

test('today review keeps every journal date while bounding the prompt text', async () => {
  const journal = dates.map(date => {
    const row = decision(date);
    row.opinion.market = '시장 흐름 '.repeat(100);
    row.opinion.sector = '업종 흐름 '.repeat(100);
    row.opinion.company = '기업 근거 '.repeat(100);
    row.opinion.rationale = '판단 근거 '.repeat(150);
    return row;
  });
  const fake = makeStore({journal});
  await generatePointAPolicyReview({store: fake.store, key: 'test', ticker: '010060', clock: () => now,
    fetcher: async (_url, options) => {
      const body = JSON.parse(options.body);
      const prompt = JSON.parse(body.input);
      assert.deepEqual(prompt.journal.map(item => item.date), dates);
      assert.deepEqual(prompt.journal.map(item => item.action), ['ALLOW', 'ALLOW']);
      for (const entry of prompt.journal) {
        assert.ok(entry.market.length <= 160);
        assert.ok(entry.sector.length <= 160);
        assert.ok(entry.company.length <= 160);
        assert.ok(entry.rationale.length <= 220);
      }
      const opinion = policyOpinion();
      return Response.json({status: 'completed', output: [{content: [{type: 'output_text', text: JSON.stringify(opinion)}]}]});
    }});
  assert.equal(compactPointAReviewJournal(journal[0]).date, dates[0]);
});

test('incomplete Luna output exposes a safe retry reason', async () => {
  const fake = makeStore();
  await assert.rejects(generatePointAPolicyReview({store: fake.store, key: 'test', ticker: '010060', clock: () => now,
    fetcher: async () => Response.json({status: 'incomplete', incomplete_details: {reason: 'max_output_tokens'}})}),
  error => error instanceof AgentDecisionError && error.status === 502 && /출력 한도/.test(error.message));
});

test('PointA review accepts bounded buy and sell adjustments without touching the stop rule', async () => {
  const base = policyOpinion('ADJUST');
  base.buyAction = 'ADJUST'; base.sellAction = 'ADJUST';
  base.entryFactor = 0.9; base.spacingFactor = 1.1;
  base.weights = [5, 10, 10, 20, 20, 30, 5];
  base.targetFactors = [1.1, 1, 0.9];
  const fake = makeStore({opinion: base});
  const row = await generatePointAPolicyReview({store: fake.store, key: 'test', ticker: '010060', clock: () => now,
    fetcher: async () => Response.json({status: 'completed', output: [{content: [{type: 'output_text', text: JSON.stringify(base)}]}]})});
  assert.equal(row.opinion.action, 'ADJUST');
  assert.deepEqual(row.recommendation.weights, base.weights);
  assert.deepEqual(row.recommendation.targets, [4.4, 8, 10.8]);
  assert.equal(row.recommendation.entryDip, 3.6);
  assert.equal(row.policy.policy.stop, 5);
  assert.equal(adjustedPointAPolicy(POINT_A.policy, base).weights[6], 5);
});
