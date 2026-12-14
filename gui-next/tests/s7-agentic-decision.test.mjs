import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {getDecisionLinkedRecords, mountAgenticDecision} from '../screens/agentic-decision/index.mjs';
import {fixtureRun, V1_FIXTURE} from './fixtures/synthetic-review.mjs';

const stylesheet = fileURLToPath(new URL('../screens/agentic-decision/styles.css', import.meta.url));

class FakeRoot {
  innerHTML = '';
  listeners = new Map();
  ownerDocument = {activeElement: null};
  focusCandidate = null;
  focusRestored = false;

  addEventListener(type, listener) { this.listeners.set(type, listener); }
  removeEventListener(type, listener) {
    if (this.listeners.get(type) === listener) this.listeners.delete(type);
  }
  contains() { return true; }
  querySelectorAll() { return this.focusCandidate ? [this.focusCandidate] : []; }
  click(action, ids) {
    const button = {
      dataset: {s7Action: action, ...ids},
      closest(selector) { return selector === '[data-s7-action]' ? this : null; },
    };
    this.ownerDocument.activeElement = button;
    this.focusCandidate = {dataset: button.dataset, focus: () => { this.focusRestored = true; }};
    this.listeners.get('click')?.({target: button});
  }
}

function mountMarkup({run = fixtureRun(), decisionId = null, eventId = null, planId = null, evidence = V1_FIXTURE.evidence} = {}) {
  const root = new FakeRoot();
  const view = mountAgenticDecision({root, run, evidence,
    selection: {decisionId, eventId, planId}});
  return {root, view};
}

test('S7 follows exact recorded IDs from a decision to simulated plans, orders, fills, and evidence', () => {
  const {root, view} = mountMarkup({decisionId: 'decision-present'});
  const linked = getDecisionLinkedRecords(fixtureRun(), V1_FIXTURE.decisions[0]);

  assert.deepEqual(linked.plans.map(row => row.planId), []);
  assert.deepEqual(linked.orders.map(row => row.orderId), ['order-a', 'order-c']);
  assert.deepEqual(linked.events.map(row => row.eventId), [
    'signal-0910', 'order-a-submitted', 'fill-a1', 'fill-a2', 'fill-b1', 'fill-same-price-other-order',
  ]);
  for (const content of [
    'run-synthetic-001', 'policy-synthetic-v1', 'decision-present', '기본값', '적용값',
    '합성 판단 근거', 'fixture.reasonText', 'fixture:decision-present', '합성 근거 A', 'order-a', 'fill-a1', 'fill-a2', 'fill-b1',
    '신호가 100100', '주문가 100000', '체결가 99500',
    '과거 성과 검증 상태', 'ON 수익률과 차이는 미검증 상태로 유지합니다.',
  ]) assert.ok(root.innerHTML.includes(content), `expected rendered screen to contain ${content}`);
  assert.ok(!root.innerHTML.includes('합성 시점 초과 근거'));
  view.destroy();
});

test('S7 does not join records by matching symbol or session date', () => {
  const run = structuredClone(fixtureRun());
  run.decisions.push({...structuredClone(run.decisions[0]), decisionId: 'decision-same-symbol-date', fillIds: []});
  run.events.push({...structuredClone(run.events.find(row => row.eventId === 'fill-a1')),
    eventId: 'fill-same-symbol-date', decisionId: 'decision-same-symbol-date', fillId: 'fill-same-symbol-date',
    signalEventId: null, orderId: 'order-unrelated'});
  run.events.push({...structuredClone(run.events.find(row => row.eventId === 'fill-a1')),
    runId: 'run-other', eventId: 'fill-same-decision-other-run', fillId: 'fill-same-decision-other-run'});

  const linked = getDecisionLinkedRecords(run, run.decisions[0]);
  assert.ok(linked.events.some(row => row.eventId === 'fill-a1'));
  assert.ok(!linked.events.some(row => row.eventId === 'fill-same-symbol-date'));
  assert.ok(!linked.events.some(row => row.eventId === 'fill-same-decision-other-run'));

  const {root, view} = mountMarkup({run, decisionId: 'decision-present'});
  assert.ok(!root.innerHTML.includes('fill-same-symbol-date'));
  assert.ok(!root.innerHTML.includes('fill-same-decision-other-run'));
  view.destroy();

  const conflictingSelection = mountMarkup({decisionId: 'decision-present', eventId: 'fill-point-b'});
  assert.ok(!conflictingSelection.root.innerHTML.includes('fill-point-b'));
  conflictingSelection.view.destroy();
});

test('S7 displays WAIT separately from a missing decision record', () => {
  const run = structuredClone(fixtureRun());
  run.decisions.push({
    decisionId: 'decision-wait', runId: run.runId, policyHash: null, mode: 'on', recordState: 'present',
    action: 'WAIT', reason: null, differences: [], evidenceRefs: [], asOf: '2026-12-14T08:50:00+09:00',
    sentAt: '2026-12-14T08:50:01+09:00', completedAt: '2026-12-14T08:50:02+09:00',
    planIds: [], fillIds: [], provenance: structuredClone(V1_FIXTURE.decisions[0].provenance),
  });
  const {root, view} = mountMarkup({run, decisionId: 'decision-wait'});

  assert.ok(root.innerHTML.includes('WAIT · 판단 기록 있음'));
  assert.ok(root.innerHTML.includes('판단 기록 없음'));
  assert.ok(root.innerHTML.includes('기록된 판단과 근거'));
  assert.ok(root.innerHTML.includes('이 decision ID에 연결된 모의 주문·체결 이벤트가 없습니다.'));
  view.destroy();
});

test('S7 exposes an exact referenced decision ID when its source row is missing', () => {
  const {root, view} = mountMarkup({decisionId: 'decision-point-b'});

  assert.ok(root.innerHTML.includes('판단 원본 누락 · 참조 ID 있음'));
  assert.ok(root.innerHTML.includes('기록된 레코드 없이 다른 자료가 이 decision ID를 참조합니다.'));
  assert.ok(root.innerHTML.includes('plan-point-b-preopen'));
  assert.ok(root.innerHTML.includes('fill-point-b'));
  assert.ok(root.innerHTML.includes('order ID의 모의 주문 레코드가 없습니다.'));
  assert.ok(!root.innerHTML.includes('합성 장전 주문 계획 사유'));
  view.destroy();

  const routeSelection = mountMarkup({eventId: 'fill-point-b'});
  assert.ok(routeSelection.root.innerHTML.includes('판단 원본 누락 · 참조 ID 있음'));
  assert.ok(routeSelection.root.innerHTML.includes('aria-pressed="true"'));
  routeSelection.view.destroy();
});

test('S7 excludes evidence that became available after as-of and never renders unverified ON values', () => {
  const run = structuredClone(fixtureRun());
  run.coverage = {...run.coverage, onReturnPct: '8765.4321', differencePctPoints: '7654.321', state: 'unverified'};
  const {root, view} = mountMarkup({run, decisionId: 'decision-after-asof'});

  assert.ok(root.innerHTML.includes('판단 기준 시각 이후 사용 가능해진 근거는 제외했습니다.'));
  assert.ok(!root.innerHTML.includes('합성 시점 초과 근거'));
  assert.ok(!root.innerHTML.includes('8765.4321'));
  assert.ok(!root.innerHTML.includes('7654.321'));
  assert.ok(root.innerHTML.includes('미검증'));
  view.destroy();
});

test('S7 filters duplicate evidence IDs using the exact eligible evidence record', () => {
  const duplicateLateEvidence = {...structuredClone(V1_FIXTURE.evidence[0]), title: '늦게 도착한 중복 근거',
    text: '이 내용은 기준 시각 이후라 표시하면 안 됩니다.',
    provenance: {...structuredClone(V1_FIXTURE.evidence[0].provenance), availableAt: '2026-12-14T08:41:00+09:00'}};
  const {root, view} = mountMarkup({decisionId: 'decision-present', evidence: [V1_FIXTURE.evidence[0], duplicateLateEvidence]});

  assert.ok(root.innerHTML.includes('합성 근거 A'));
  assert.ok(!root.innerHTML.includes('늦게 도착한 중복 근거'));
  assert.ok(!root.innerHTML.includes('이 내용은 기준 시각 이후라 표시하면 안 됩니다.'));
  assert.ok(root.innerHTML.includes('판단 기준 시각 이후 사용 가능해진 근거는 제외했습니다.'));
  view.destroy();
});

test('selection callbacks use recorded IDs and destroy removes the delegated listener', () => {
  const root = new FakeRoot();
  const selections = [];
  const view = mountAgenticDecision({root, run: fixtureRun(), evidence: V1_FIXTURE.evidence,
    onSelectionChange: selection => selections.push(selection)});

  root.click('select-decision', {decisionId: 'decision-point-b'});
  assert.deepEqual(selections.at(-1), {decisionId: 'decision-point-b', planId: null, eventId: null});
  assert.equal(root.focusRestored, true);
  root.click('select-event', {eventId: 'fill-point-b'});
  assert.deepEqual(selections.at(-1), {
    decisionId: 'decision-point-b', planId: 'plan-point-b-preopen', eventId: 'fill-point-b',
  });
  assert.ok(root.innerHTML.includes('plan-point-b-preopen'));

  view.destroy();
  assert.equal(root.listeners.has('click'), false);
  assert.equal(root.innerHTML, '');
  const count = selections.length;
  root.click('select-decision', {decisionId: 'decision-present'});
  assert.equal(selections.length, count);
});

test('S7 styles are rooted under the module class', () => {
  const css = readFileSync(stylesheet, 'utf8');
  assert.match(css, /\.s7-agentic\s*\{/);
  assert.doesNotMatch(css, /(^|\n)\s*(?::root|html|body|\*)\s*[{,]/);
  for (const line of css.split('\n').map(value => value.trim()).filter(value => value.endsWith('{') && !value.startsWith('@'))) {
    assert.ok(line.startsWith('.s7-agentic'), `unscoped selector: ${line}`);
  }
});
