import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {normalizeMarketIntelligence} from '../adapters/market-intelligence.mjs';
import {
  marketEvidenceStateLabel,
  mountMarketIntelligence,
} from '../screens/market-intelligence/index.mjs';
import {S9_SYNTHETIC_FIXTURE} from '../screens/market-intelligence/fixtures.mjs';

const stylesheet = fileURLToPath(new URL('../screens/market-intelligence/styles.css', import.meta.url));

function normalizedRecord(raw = S9_SYNTHETIC_FIXTURE.record) {
  const result = normalizeMarketIntelligence(raw, {evidenceState: 'synthetic'});
  assert.equal(result.ok, true, result.issues.map(item => item.code).join(', '));
  return result.data;
}

class FakeRoot {
  innerHTML = '';
  listeners = new Map();
  ownerDocument = {activeElement: null};
  candidates = [];

  addEventListener(type, listener) {
    const listeners = this.listeners.get(type) ?? new Set();
    listeners.add(listener);
    this.listeners.set(type, listeners);
  }

  removeEventListener(type, listener) { this.listeners.get(type)?.delete(listener); }
  contains() { return true; }
  querySelectorAll() { return this.candidates; }

  click(action, values = {}) {
    const button = {
      disabled: false,
      dataset: {s9Action: action, ...values},
      closest(selector) { return selector === '[data-s9-action]' ? this : null; },
      focus() { this.focused = true; },
    };
    this.ownerDocument.activeElement = button;
    this.candidates = [button];
    for (const listener of this.listeners.get('click') ?? []) listener({target: button});
    return button;
  }
}

function mount({record = normalizedRecord(), ...options} = {}) {
  const root = new FakeRoot();
  const view = mountMarketIntelligence({root, record, ...options});
  return {root, view};
}

test('S9 consumes the normalized S3 record and keeps report summaries separate from original observations', () => {
  const {root, view} = mount();
  const markup = root.innerHTML;

  for (const text of [
    '기준 시각의 핵심 변화와 후속 확인', '합성 금리 경로 변화',
    '기록된 요약: 합성 기준금리 경로 예상이 한 단계 상향되었습니다.',
    '다음 지표 발표 때 같은 경로가 유지되는지 확인합니다.',
    '거시 환경', '합성 장기 금리', '이전 값', '4.00', '4.10', '기록된 거시 영향 문장입니다.',
    '종목별 영향', 'SYNTH-KR-001', '보고서에 기록된 종목 영향 문장입니다.',
    '원문 관측과 출처', '합성 관측 원문: 기준 금리 4.10%. 이 문구는 요약과 별도로 유지됩니다.',
    'evidence-synthetic-rate', 'market-record-synthetic-001', 'https://source.invalid/synthetic/rates-001',
    '발표 publishedAt', '사용 가능 availableAt', '자료 기준 asOf', '수집 capturedAt',
    '합성 · synthetic', '복원 · restored', '합성 픽스처입니다.',
  ]) assert.ok(markup.includes(text), `expected screen to include: ${text}`);
  assert.ok(!markup.includes('0.10'), 'the screen must not calculate a macro delta');
  assert.ok(markup.includes('사용 가능 후 22시간 9분 경과'));
  assert.ok(!markup.includes('<a '), 'source references must not navigate to external URLs');
  view.destroy();
});

test('S9 hides future, unresolved, and time-unknown source text and all summaries that depend on them', () => {
  const {root, view} = mount();

  for (const forbidden of [
    '미래 시각 합성 변화 — 화면에 표시되면 안 됨', '미래 자료 제목 — 화면에 표시되면 안 됨',
    '미래 원문 내용 — 화면에 표시되면 안 됨', '원문 없는 변화 — 제목과 본문에 표시되면 안 됨',
    '출처 ID가 해소되지 않아 이 문장은 숨겨야 합니다.', 'SYNTH-KR-002',
    '사용 가능 시각이 없는 원문 내용 — 화면에 표시되면 안 됨',
  ]) assert.ok(!root.innerHTML.includes(forbidden), `future or unsupported content leaked: ${forbidden}`);
  assert.ok(root.innerHTML.includes('기준 시각 이후 발표·사용 가능·자료 기준 시간이 있는 원문 1건의 본문을 숨겼습니다.'));
  assert.ok(root.innerHTML.includes('사용 가능 시각을 확인할 수 없는 원문 1건은 근거와 본문에서 제외했습니다.'));
  assert.ok(root.innerHTML.includes('evidence-synthetic-time-missing'));
  assert.ok(root.innerHTML.includes('미검증 · unverified'));
  assert.ok(!root.innerHTML.includes('시간 정보 없는 합성 원문 — 본문 제외 대상'));
  assert.ok(root.innerHTML.includes('원문 참조 ID · evidence-synthetic-absent'));
  assert.ok(root.innerHTML.includes('출처 원문 없음 · missing'));
  view.destroy();
});

test('an earlier requested cutoff blocks a report whose own as-of time is later', () => {
  const {root, view} = mount({asOf: '2026-12-14T10:03:00+09:00'});

  assert.ok(!root.innerHTML.includes('합성 금리 경로 변화'));
  assert.ok(!root.innerHTML.includes('기록된 요약: 합성 기준금리'));
  assert.ok(root.innerHTML.includes('자료 기준 asOf이 기준 시각 이후'));
  assert.ok(root.innerHTML.includes('합성 관측 원문: 기준 금리 4.10%'));
  assert.equal(view.getState().asOf, '2026-12-14T10:03:00+09:00');
  view.destroy();
});

test('S9 requires unique exact evidence IDs and does not borrow a duplicate-ID source', () => {
  const raw = structuredClone(S9_SYNTHETIC_FIXTURE.record);
  raw.evidence.push({...structuredClone(raw.evidence[0]), title: '중복 ID 원문', text: '다른 원문 내용'});
  const {root, view} = mount({record: normalizedRecord(raw)});

  assert.ok(!root.innerHTML.includes('합성 금리 경로 변화'));
  assert.ok(!root.innerHTML.includes('중복 ID 원문'));
  assert.ok(root.innerHTML.includes('출처 ID 중복 · ambiguous'));
  view.destroy();
});

test('S9 preserves observed, restored, and synthetic labels as distinct state values', () => {
  assert.equal(marketEvidenceStateLabel('observed'), '관측 · observed');
  assert.equal(marketEvidenceStateLabel('restored'), '복원 · restored');
  assert.equal(marketEvidenceStateLabel('synthetic'), '합성 · synthetic');
  assert.equal(marketEvidenceStateLabel('missing'), '누락 · missing');
  assert.equal(marketEvidenceStateLabel('unverified'), '미검증 · unverified');
});

test('selection returns exact evidence identity, update retains the module contract, and destroy cleans up', () => {
  const selections = [];
  const {root, view} = mount({onSelectionChange: selection => selections.push(selection)});
  assert.ok(root.innerHTML.includes('data-symbol="SYNTH-KR-003"'));
  const selected = root.click('select-evidence', {
    sourceRecordId: 'evidence-synthetic-rate', evidenceId: 'evidence-synthetic-rate',
  });

  assert.deepEqual(selections.at(-1), {
    symbol: null,
    evidence: {sourceRecordId: 'evidence-synthetic-rate', evidenceId: 'evidence-synthetic-rate'},
  });
  assert.equal(selected.focused, true);
  assert.ok(root.innerHTML.includes('data-selected="true"'));

  root.click('select-symbol', {symbol: 'SYNTH-KR-001'});
  assert.equal(view.getState().selectedSymbol, 'SYNTH-KR-001');
  assert.deepEqual(selections.at(-1), {
    symbol: 'SYNTH-KR-001',
    evidence: {sourceRecordId: 'evidence-synthetic-rate', evidenceId: 'evidence-synthetic-rate'},
  });

  view.update({record: normalizedRecord(), selectedSymbol: null, selectedEvidence: null});
  assert.equal(view.getState().selectedSymbol, null);
  assert.equal(view.getState().selectedEvidence, null);
  view.destroy();
  assert.equal(root.listeners.get('click')?.size ?? 0, 0);
  assert.equal(root.innerHTML, '');
  const count = selections.length;
  root.click('select-evidence', {sourceRecordId: 'x', evidenceId: 'y'});
  assert.equal(selections.length, count);
});

test('S9 handles a missing record without inventing values', () => {
  const {root, view} = mount({record: null});
  assert.ok(root.innerHTML.includes('자료가 주입되지 않았습니다.'));
  assert.ok(root.innerHTML.includes('S3 정규화 레코드를 입력받습니다.'));
  assert.ok(!root.innerHTML.includes('SYNTH-KR-001'));
  view.destroy();
});

test('S9 hides source and report bodies when the record has no usable as-of cutoff', () => {
  const record = normalizedRecord();
  record.asOf = null;
  record.provenance.asOf = null;
  const {root, view} = mount({record});

  assert.ok(!root.innerHTML.includes('기록된 요약: 합성 기준금리'));
  assert.ok(!root.innerHTML.includes('합성 관측 원문: 기준 금리 4.10%'));
  assert.ok(root.innerHTML.includes('기준 시각 기록 없음'));
  assert.ok(root.innerHTML.includes('기준 시각이 없어 원문'));
  assert.ok(root.innerHTML.includes('evidence-synthetic-rate'));
  assert.ok(root.innerHTML.includes('원문 제목·내용·참조 URL을 숨겼습니다.'));
  view.destroy();
});

test('S9 stylesheet selectors are scoped to the screen root', () => {
  const css = readFileSync(stylesheet, 'utf8');
  assert.match(css, /\.s9-market-intelligence\s*\{/);
  assert.doesNotMatch(css, /(^|\n)\s*(?::root|html|body|\*)\s*[{,]/);
  for (const line of css.split('\n').map(value => value.trim()).filter(value => value.endsWith('{') && !value.startsWith('@'))) {
    assert.ok(line.startsWith('.s9-market-intelligence'), `unscoped selector: ${line}`);
  }
});
