import {COMPANIES} from './market-intelligence-config.mjs';
import {continuousSessionBounds} from './runtime/market.mjs';
import {AGENT_VERSION, agentActionLabel} from './runtime/agentic-decisions.mjs';
import {kstDate} from './runtime/macro-context.mjs';
import {POINT_A} from './runtime/point-a.mjs';
import {isLadderMode} from './capital-ladder.mjs';
import {PLAN_VERSION, LEGACY_PLAN_VERSIONS, adjustedLadder, orderPlanPolicy} from './runtime/order-plans.mjs';

const find = selector => document.querySelector(selector);
const modes = {observed: '관측 모드', retrospective: '과거 복원'};
const kst = new Intl.DateTimeFormat('ko-KR', {dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Seoul'});
const cleanNarrative = value => typeof value === 'string' ? value.replace(/\s*\[[^\]]*\]/g, '').trim() : value;
const shortNarrative = value => {
  const clean = cleanNarrative(value);
  return typeof clean === 'string' && clean.length > 220 ? clean.slice(0, 219).trimEnd() + '…' : clean;
};
let mounted = false;
let availablePolicies = [];

const knownMode = mode => mode === 'mixed' ? '관측/복원 혼합' : modes[mode] ?? '모드 미확인';
export function decisionModeLabel(row) {
  if (!row?.mode) return '모드 미확인';
  const synthetic = row.synthetic === true || ['fixture', 'synthetic'].includes(row.sourceClass)
    || row.origin === 'fixture';
  if (synthetic) return knownMode(row.mode) + ' · 합성 fixture · 실측 아님';
  if (row.sourceClass === 'restored' || row.mode === 'retrospective') return '과거 복원 · 실측 아님';
  if (row.mode === 'observed' && row.sourceClass === 'observed') return '장전 실측 · 출처 확인';
  if (row.mode === 'observed') return '관측 모드 · provenance 미확인';
  return knownMode(row.mode);
}
export async function orderPlanVersionFor(policy) {
  const {id, name, ...parameters} = orderPlanPolicy(policy);
  const entries = Object.entries(parameters).sort();
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(entries)));
  const hash = [...new Uint8Array(digest)].map(value => value.toString(16).padStart(2, '0')).join('');
  return PLAN_VERSION + ':' + hash;
}

function timestampText(value) {
  if (value == null || value === '') return null;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? kst.format(date) : null;
}
export function formatRecordTime(value) {
  return timestampText(value) ?? '시각 미기록';
}

export function pointBSourceLabel(record) {
  if (!record) return 'UNVERIFIED · 조회 가능한 결과가 없습니다.';
  if (record.synthetic || ['fixture', 'synthetic'].includes(record.sourceClass)) return '합성 fixture · 실측 아님';
  if (record.sourceClass === 'restored' || record.mode === 'retrospective') return '과거 복원 · 실측 아님';
  if (record.sourceClass === 'observed') {
    return record.status === 'ON' ? '장전 실측 · 커버리지 확인' : '관측 표기 · 커버리지 미검증';
  }
  return record.status === 'UNVERIFIED' ? 'UNVERIFIED · 근거 부족' : '자료 유형 미확인';
}

export function normalizePointBReplay(payload) {
  if (!payload || typeof payload !== 'object') return null;
  const envelope = payload.record ?? payload.run ?? payload.latest ?? payload;
  if (!envelope || typeof envelope !== 'object') return null;
  const result = envelope.result ?? envelope.replay ?? envelope.comparison ?? envelope;
  const coverage = result.coverage ?? envelope.coverage ?? null;
  const off = result.off ?? envelope.off ?? null;
  const on = result.on ?? envelope.on ?? null;
  if (!coverage && !off && !on) return null;
  const sourceProof = result.sourceProof ?? envelope.sourceProof ?? null;
  const directDaily = Array.isArray(result.daily) ? result.daily : Array.isArray(envelope.daily) ? envelope.daily : [];
  const audit = Array.isArray(result.audit) ? result.audit : Array.isArray(envelope.audit) ? envelope.audit : [];
  const dailySource = directDaily.length ? directDaily : audit.length ? audit
    : sourceProof && typeof sourceProof === 'object' && !Array.isArray(sourceProof)
      ? Object.entries(sourceProof).map(([date, proof]) => ({date, ...proof})) : [];
  const daily = dailySource.map(day => {
    const proof = typeof day?.date === 'string' ? sourceProof?.[day.date] : null;
    if (!proof) return day;
    const syntheticProof = proof.status === 'SYNTHETIC_FIXTURE';
    const verifiedProof = proof.status === 'VERIFIED_OBSERVED';
    return {
      ...day,
      status: syntheticProof ? 'SYNTHETIC' : verifiedProof ? 'ON' : 'UNVERIFIED',
      mode: verifiedProof ? 'observed' : day.mode ?? null,
      sourceClass: syntheticProof ? 'fixture' : verifiedProof ? 'observed' : null,
      synthetic: syntheticProof,
      packetId: proof.packetRecordId ?? day.packetId ?? null,
      snapshotId: proof.snapshotId ?? day.snapshotId ?? null,
      reason: proof.reason ?? null,
    };
  });
  const rawStatus = coverage?.status ?? 'UNVERIFIED';
  const missing = coverage?.missing;
  const simulated = coverage?.simulated;
  const expected = coverage?.expected;
  const observed = coverage?.observed;
  const proofRows = sourceProof && typeof sourceProof === 'object' && !Array.isArray(sourceProof)
    ? Object.values(sourceProof) : [];
  const verifiedBridgeOutput = result.onEligibility === 'VERIFIED_OBSERVED' && rawStatus === 'ON'
    && Number.isFinite(expected) && expected > 0 && observed === expected
    && missing === 0 && simulated === 0 && proofRows.length === expected
    && proofRows.every(row => row?.status === 'VERIFIED_OBSERVED')
    && envelope.synthetic !== true && result.synthetic !== true
    && envelope.reconstructed !== true && result.reconstructed !== true
    && envelope.origin !== 'fixture' && result.origin !== 'fixture'
    && !daily.some(row => row.synthetic === true);
  const sourceClass = envelope.sourceClass ?? envelope.provenance?.sourceClass
    ?? result.sourceClass ?? (verifiedBridgeOutput ? 'observed'
      : daily.some(row => row.synthetic === true) ? 'fixture' : null);
  const mode = envelope.mode ?? envelope.dataMode ?? result.mode
    ?? (verifiedBridgeOutput ? 'observed' : null);
  const verifiedObserved = mode === 'observed' && sourceClass === 'observed'
    && envelope.synthetic !== true && result.synthetic !== true
    && envelope.reconstructed !== true && result.reconstructed !== true
    && envelope.origin !== 'fixture' && result.origin !== 'fixture'
    && !daily.some(row => row.synthetic === true);
  const complete = rawStatus === 'ON' && verifiedObserved
    && Number.isFinite(expected) && expected > 0 && observed === expected
    && missing === 0 && simulated === 0;
  const status = rawStatus === 'ON' && !complete ? 'UNVERIFIED' : rawStatus;
  const saved = envelope.persisted ?? envelope.saved;
  const resultId = result.resultId ?? envelope.resultId;
  const packetIds = new Set(sourceProof && typeof sourceProof === 'object' && !Array.isArray(sourceProof)
    ? Object.values(sourceProof).map(row => row?.packetRecordId).filter(value => typeof value === 'string') : []);
  const amount = value => Number.isFinite(value) ? value : null;
  const count = value => Number.isFinite(value) ? value : Array.isArray(value) ? value.length : null;
  const pct = row => amount(row?.netPct ?? row?.net);
  return {
    id: envelope.id ?? envelope.runId ?? resultId ?? null,
    createdAt: envelope.created_at ?? envelope.createdAt ?? null,
    persisted: typeof saved === 'boolean' ? saved : typeof resultId === 'string' ? true : null,
    mode,
    sourceClass,
    rawCoverageStatus: rawStatus,
    offVersion: envelope.offVersion ?? result.offVersion ?? result.off?.policyVersion ?? null,
    onVersion: envelope.onVersion ?? result.onVersion ?? result.on?.policyVersion
      ?? result.policyVersion ?? envelope.policyVersion ?? envelope.version ?? null,
    policyVersion: envelope.policyVersion ?? result.policyVersion ?? envelope.version ?? null,
    scope: result.scope ?? envelope.scope ?? null,
    stress: result.stress ?? envelope.stress ?? null,
    snapshotId: envelope.snapshotId ?? envelope.lineage?.snapshotId ?? null,
    packetId: envelope.packetId ?? envelope.lineage?.packetId ?? (packetIds.size === 1 ? [...packetIds][0] : null),
    requestSha256: envelope.requestSha256 ?? envelope.lineage?.requestSha256 ?? null,
    responseSha256: envelope.responseSha256 ?? envelope.lineage?.responseSha256 ?? null,
    status,
    synthetic: status === 'SYNTHETIC' || sourceClass === 'fixture' || sourceClass === 'synthetic'
      || daily.some(row => row.synthetic === true),
    coverage: {
      expected: amount(coverage?.expected), observed: amount(coverage?.observed),
      simulated: amount(coverage?.simulated), missing: amount(coverage?.missing),
    },
    off: {netPct: pct(off), orders: count(off?.orders), completed: count(off?.completed)},
    on: {netPct: complete ? pct(on) : null, orders: count(on?.orders), completed: count(on?.completed)},
    differencePctPoints: complete ? amount(result.differencePctPoints ?? result.difference) : null,
    daily,
  };
}

const safePointBId = value => typeof value === 'string'
  && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value)
  && !value.includes('..');

function resolvePointBReplayInput(payload, selection) {
  const envelope = payload?.record ?? payload?.run ?? payload?.latest ?? payload;
  const result = envelope?.result ?? envelope?.replay ?? envelope?.comparison ?? envelope;
  const datasetId = result?.datasetId ?? envelope?.datasetId;
  const ticker = result?.ticker ?? envelope?.ticker;
  const policyVersion = result?.policyVersion ?? envelope?.policyVersion;
  const scope = result?.scope ?? envelope?.scope;
  const stress = result?.stress ?? envelope?.stress;
  const sourceProof = result?.sourceProof ?? envelope?.sourceProof;
  const expected = result?.coverage?.expected;
  if (result?.contractVersion !== 'point-b-replay-result-v1'
      || !/^[a-f0-9]{64}$/.test(datasetId ?? '')
      || ticker !== POINT_A.dataset.ticker || policyVersion !== 'point-b-research-v2'
      || scope !== selection.scope || stress !== selection.stress
      || !safePointBId(result?.resultId ?? envelope?.id ?? '')
      || typeof sourceProof !== 'object' || sourceProof === null || Array.isArray(sourceProof)
      || !Number.isInteger(expected) || expected < 1) {
    return {input: null, reason: '저장 결과에서 dataset, 범위, 비용, 재생 번호를 확인할 수 없습니다.'};
  }
  const dates = Object.entries(sourceProof);
  if (dates.length !== expected) {
    return {input: null, reason: '저장 결과의 날짜별 입력 근거가 불완전하여 재생을 차단했습니다.'};
  }
  const artifacts = {};
  for (const [date, proof] of dates) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !proof || typeof proof !== 'object' || Array.isArray(proof)) {
      return {input: null, reason: '저장 결과의 날짜별 입력 근거 형식이 올바르지 않습니다.'};
    }
    const hasPacket = typeof proof.packetRecordId === 'string';
    const hasAttestation = typeof proof.attestationId === 'string';
    if (hasPacket && hasAttestation && safePointBId(proof.packetRecordId)
        && safePointBId(proof.attestationId)) {
      artifacts[date] = {packetId: proof.packetRecordId, attestationId: proof.attestationId};
    } else if (proof.reason !== 'MISSING_ARTIFACT_REFERENCE' || hasPacket || hasAttestation) {
      return {input: null, reason: '저장 결과에서 원래 packet·attestation 참조를 확인할 수 없어 재생을 차단했습니다.'};
    }
  }
  return {input: {
    contractVersion: 'point-b-bridge-v1', ticker, datasetId, policyVersion, scope, stress, artifacts,
  }, reason: null};
}

export function createPointBReplayController(getResponse, onState = () => {}) {
  let sequence = 0;
  let current = null;
  let currentReplayInput = null;
  let currentReplayBlockReason = '저장 결과에서 재생 입력을 확인할 수 없습니다.';
  let currentSelection = null;
  const selectionOf = input => ({scope: input.scope ?? 'all', stress: input.stress === true});
  const selectionKey = selection => JSON.stringify(selection);
  async function execute(method, input, selection) {
    const requestId = ++sequence;
    onState({state: 'loading', record: current, action: method === 'POST' ? 'replay' : 'read'});
    const path = 'point-b-replay' + (method === 'GET'
      ? '?' + new URLSearchParams({scope: input.scope, stress: String(input.stress)}) : '');
    const options = method === 'GET' ? undefined : {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify(input),
    };
    try {
      const response = await getResponse(path, options);
      const body = await response.json();
      if (!response.ok && method === 'GET' && response.status === 404 && body?.code === 'RESULT_NOT_FOUND') {
        if (requestId !== sequence) return {stale: true, record: null};
        current = null;
        currentReplayInput = null;
        currentReplayBlockReason = '선택한 범위와 비용 설정에 맞는 저장 결과가 없습니다.';
        onState({state: 'empty', record: null, action: 'read'});
        return {stale: false, record: null};
      }
      if (!response.ok) throw new Error(body?.message ?? body?.code ?? 'Point B 재생 결과를 불러오지 못했습니다.');
      if (requestId !== sequence) return {stale: true, record: null};
      current = normalizePointBReplay(body);
      if (method === 'GET') {
        const resolved = resolvePointBReplayInput(body, selection);
        currentReplayInput = resolved.input;
        currentReplayBlockReason = resolved.reason ?? '';
      } else if (current) current.persisted = false;
      onState({state: current ? 'loaded' : 'empty', record: current, action: method === 'POST' ? 'replay' : 'read'});
      return {stale: false, record: current};
    } catch (error) {
      if (requestId === sequence) {
        if (method === 'GET') currentReplayBlockReason = error.message;
        onState({state: 'error', record: current, error, action: method === 'POST' ? 'replay' : 'read'});
      }
      return {stale: requestId !== sequence, error};
    }
  }
  function blocked(message) {
    const error = Object.assign(new Error(message), {code: 'REPLAY_INPUT_UNAVAILABLE'});
    onState({state: 'blocked', record: current, error, action: 'replay'});
    return Promise.resolve({stale: false, blocked: true, error});
  }
  return {
    read(input = {}) {
      const selection = selectionOf(input);
      currentSelection = selectionKey(selection);
      currentReplayInput = null;
      currentReplayBlockReason = '저장 결과를 조회한 뒤 재생할 수 있습니다.';
      return execute('GET', selection, selection);
    },
    replay(input = {}) {
      const selection = selectionOf(input);
      if (currentSelection !== selectionKey(selection)) {
        return blocked('먼저 현재 범위와 비용 설정의 저장 결과를 조회해야 합니다.');
      }
      if (!currentReplayInput) {
        return blocked(currentReplayBlockReason || '재생에 필요한 dataset과 날짜별 packet·attestation 참조를 저장 결과에서 확인할 수 없습니다.');
      }
      return execute('POST', currentReplayInput, selection);
    },
  };
}

function showDecision(row) {
  find('#a1-detail').hidden = !row;
  const opinion = row?.opinion ?? {};
  find('#aw-a1-state').textContent = opinion.action
    ? agentActionLabel(opinion.action, row.version) : '판단 미기록';
  if (!row) return;
  const items = [
    ['판단', opinion.action ? agentActionLabel(opinion.action, row.version) : '판단 미기록'],
    ['모드', decisionModeLabel(row)], ['A1 버전', row.version ?? '버전 미확인'],
    ['시장', opinion.market ?? '—'], ['업종', opinion.sector ?? '—'], ['기업', opinion.company ?? '—'],
    ['판단 사유', opinion.rationale ?? '저장된 판단 근거가 없습니다.'],
    ['정보 기준', formatRecordTime(row.as_of)], ['판단 완료', formatRecordTime(row.completed_at)],
    ['저장 시각', formatRecordTime(row.created_at)],
  ];
  find('#a1-opinion').replaceChildren(...items.map(([label, value]) => {
    const group = document.createElement('div');
    if (['시장', '업종', '기업', '판단 사유'].includes(label)) group.className = 'agent-narrative';
    const term = document.createElement('dt');
    const detail = document.createElement('dd');
    term.textContent = label;
    detail.textContent = ['시장', '업종', '기업', '판단 사유'].includes(label) ? cleanNarrative(value) ?? '—' : value;
    group.append(term, detail);
    return group;
  }));
  const cited = new Set(Array.isArray(opinion.evidence_ids) ? opinion.evidence_ids : []);
  const evidence = Array.isArray(row.evidence) ? row.evidence : [];
  find('#a1-evidence').replaceChildren(...evidence.filter(item => cited.has(item.id)).map(item => {
    const li = document.createElement('li');
    const value = item.text ?? [item.value, item.unit].filter(value => value != null).join(' ');
    li.textContent = (item.label ?? item.kind ?? '근거') + ' · ' + (value || '내용 미기록')
      + ' · ' + formatRecordTime(item.availableAt) + (item.reconstructed ? ' · 복원' : '');
    for (const source of item.sources ?? [{url: item.url, title: item.source}]) {
      if (!source?.url?.startsWith('https://')) continue;
      const link = document.createElement('a');
      link.href = source.url;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.textContent = source.title ?? '출처';
      li.append(' · ', link);
    }
    return li;
  }));
}
export function mountAgenticDecision(getResponse, policies, pane = 'journal') {
  const planForm = find('#l4-plan');
  const selection = planForm.elements.policy;
  const selected = selection.value;
  availablePolicies = [{...POINT_A.policy, name: 'PointA'},
    ...(Array.isArray(policies) ? policies : [])
      .filter(policy => isLadderMode(policy.entryMode) && policy.id !== POINT_A.policy.id)];
  selection.replaceChildren(...availablePolicies.map(policy => new Option(policy.name, policy.id)));
  if (availablePolicies.some(policy => policy.id === selected)) selection.value = selected;
  const setTab = (name, updateHash = false) => {
    const next = ['journal', 'policy', 'simulation', 'history', 'point-b'].includes(name) ? name : 'journal';
    for (const button of document.querySelectorAll('[data-aw-tab]')) button.setAttribute('aria-pressed', String(button.dataset.awTab === next));
    for (const section of document.querySelectorAll('[data-aw-pane]')) section.hidden = section.dataset.awPane !== next;
    if (updateHash && location.hash !== '#agentic-decision/' + next) location.hash = 'agentic-decision/' + next;
  };
  if (mounted) {
    setTab(pane, false);
    return;
  }
  mounted = true;
  const ticker = find('#a1-ticker');
  const status = find('#a1-status');
  const request = (params, options) => getResponse('agent-decisions?' + new URLSearchParams(params), options)
    .then(async response => {
      const body = await response.json();
      if (!response.ok) throw new Error(body?.message ?? 'A1-v2 판단 기록을 불러오지 못했습니다.');
      return Array.isArray(body) ? body : Array.isArray(body?.items) ? body.items : [];
    });
  const wait = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));
  const splitDateWindows = (days, maxCount = Infinity, maxSpanDays = Infinity) => {
    const sorted = [...new Set(days)].sort();
    const windows = [];
    let current = [];
    for (const day of sorted) {
      const span = current.length ? (Date.parse(day) - Date.parse(current[0])) / 86400000 : 0;
      if (current.length && (current.length >= maxCount || span > maxSpanDays)) {
        windows.push(current);
        current = [];
      }
      current.push(day);
    }
    if (current.length) windows.push(current);
    return windows;
  };
  async function postBackground(path, input, label) {
    try {
      await getResponse(path, {
        method: 'POST', headers: {'Content-Type': 'application/json'},
        signal: AbortSignal.timeout(25_000), body: JSON.stringify(input),
      });
    } catch (error) {
      if (error.status === 409) return;
      throw new Error(error.message ?? label + ' 일괄 작업 요청 실패.');
    }
  }
  async function waitForDates(days, loadRows, label, onProgress) {
    const wanted = new Set(days);
    const start = Date.now();
    const deadline = start + 14 * 60_000;
    let lastCount = -1;
    let lastProgress = start;
    while (Date.now() < deadline) {
      const rows = await loadRows();
      const found = new Set(rows.map(row => row.target_date).filter(day => wanted.has(day)));
      onProgress?.(found.size, wanted.size);
      if (found.size === wanted.size) return rows;
      const now = Date.now();
      if (found.size > lastCount) {
        lastCount = found.size;
        lastProgress = now;
      } else if (now - lastProgress > 5 * 60_000) {
        throw new Error(label + ' 생성이 5분 동안 진행되지 않았습니다. 누락 ' +
          [...wanted].filter(day => !found.has(day)).join(', '));
      }
      await wait(3_000);
    }
    const rows = await loadRows();
    const found = new Set(rows.map(row => row.target_date).filter(day => wanted.has(day)));
    throw new Error(label + ' 백그라운드 생성 제한 시간에 도달했습니다. 누락 ' +
      [...wanted].filter(day => !found.has(day)).join(', '));
  }
  async function ensureA1Days(symbol, days, onProgress) {
    for (const window of splitDateWindows(days, Infinity, 62)) {
      const range = {ticker: symbol, start: window[0], end: window.at(-1)};
      await postBackground('agent-market-journal', range, 'A1-v2');
      await waitForDates(window, () => request({...range, mode: 'retrospective'}, {
        signal: AbortSignal.timeout(25_000),
      }), 'A1-v2', (count, total) => onProgress?.('A1-v2 백그라운드 생성 중 · ' + count + '/' + total + '일'));
    }
  }
  async function loadPlanRows(symbol, start, end, mode, detail = false, version = null) {
    const params = {ticker: symbol, start, end, mode};
    if (detail) params.detail = '1';
    if (version) params.version = version;
    const response = await getResponse('agent-order-plans?' + new URLSearchParams(params), {
      signal: AbortSignal.timeout(25_000),
    });
    const rows = await response.json();
    if (!response.ok) throw new Error(rows?.message ?? 'PointA 주문 계획을 불러오지 못했습니다.');
    return Array.isArray(rows) ? rows : Array.isArray(rows?.items) ? rows.items : [];
  }
  async function ensureOrderPlanDays(symbol, days, policy, onProgress) {
    const pending = [...new Set(days)].sort();
    if (!pending.length) return;
    let completed = 0;
    const version = await orderPlanVersionFor(policy);
    for (const window of splitDateWindows(pending, 6, 20)) {
      await postBackground('agent-order-plan-journal', {ticker: symbol, dates: window, policy}, 'PointA');
      await waitForDates(window,
        () => loadPlanRows(symbol, window[0], window.at(-1), 'retrospective', false, version),
        'PointA 주문 계획',
        (count, total) => onProgress?.('PointA 백그라운드 계획 저장 확인 중 · '
          + (completed + count) + '/' + pending.length + '일'));
      completed += window.length;
    }
  }
  let sequence = 0;
  let detailSequence = 0;
  let journalReady = false;
  let historySequence = 0;
  let reviewError = '';
  let reviewing = false;
  const contextKey = () => JSON.stringify([ticker.value, startDate.value, endDate.value]);
  let journalSessions = [];
  let journalRows = [];
  let reviewRow = null;
  let backfillActive = false;
  let simulating = false;
  const generatingDates = new Set();
  const startDate = find('#a1-start'), endDate = find('#a1-end');
  const planDate = planForm.elements.date;
  const planMode = planForm.elements.mode;
  const planStatus = find('#l4-plan-status');
  const planDetail = find('#l4-plan-detail');
  const reviewButton = find('#aw-pointa-review');
  const coverage = find('#a1-coverage');
  for (const button of document.querySelectorAll('[data-aw-tab]')) {
    button.addEventListener('click', () => setTab(button.dataset.awTab, true));
  }
  setTab(pane, false);
  function syncContext(day, kind) {
    planDate.value = day;
    planMode.value = kind;
    find('#aw-context').textContent = day + ' · ' + knownMode(kind);
    resetPlan();
    void loadSavedPlan();
  }
  const now = kstDate(Date.now());
  startDate.max = endDate.max = planDate.max = now;
  const simulationForm = find('#a1-simulate');
  simulationForm.elements.start.max = simulationForm.elements.end.max = now;
  simulationForm.elements.end.value = now;
  endDate.value = now;
  planDate.value = now;
  ticker.replaceChildren(...Object.entries(COMPANIES).map(([code, company]) => new Option(company.name, code)));
  if (availablePolicies.some(policy => policy.id === POINT_A.policy.id)) selection.value = POINT_A.policy.id;
  find('#aw-policy-state').textContent = 'PointA · OCI';
  function renderHistory(rows) {
    const safeRows = Array.isArray(rows) ? rows : [];
    find('#aw-history-rows').replaceChildren(...safeRows.map(row => {
      const tr = document.createElement('tr');
      for (const value of [row.target_date ?? '날짜 미상', decisionModeLabel(row),
        row.version ?? '버전 미확인', row.opinion?.action
          ? agentActionLabel(row.opinion.action, row.version) : '판단 미기록']) {
        tr.insertCell().textContent = value;
      }
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = '조회';
      button.addEventListener('click', () => {
        setTab('journal', true);
        if (row.target_date && row.mode) void openRecord(row.target_date, row.mode, row.version);
      });
      tr.insertCell().append(button);
      return tr;
    }));
  }
  function renderPolicyReview(row) {
    reviewRow = row;
    const result = find('#aw-pointa-review-result');
    result.hidden = !row;
    if (!row) {
      find('#aw-plan-state').textContent = '미검토';
      return;
    }
    const opinion = row.opinion ?? {};
    const recommendation = row.recommendation ?? POINT_A.policy;
    const evidence = Array.isArray(row.evidence) ? row.evidence : [];
    const keep = opinion.action === 'KEEP';
    find('#aw-plan-state').textContent = keep ? 'PointA 유지' : '조정 검토';
    find('#aw-pointa-review-title').textContent = keep ? 'PointA 정책 유지 권고' : 'PointA 정책 조정 권고';
    const lastSourceTime = Math.max(...evidence.filter(item => item?.id?.startsWith('today:'))
      .map(item => Date.parse(item.availableAt)).filter(Number.isFinite));
    find('#aw-pointa-review-freshness').textContent = (row.review_date ?? '검토일 미기록') + ' · 검토 시각 ' + formatRecordTime(row.as_of) +
      (Number.isFinite(lastSourceTime) ? ' · 당일 최신 자료 수집 ' + kst.format(new Date(lastSourceTime)) : '') +
      ' · 확신도 ' + ({LOW: '낮음', MEDIUM: '보통', HIGH: '높음'}[opinion.confidence] ?? '미표시');
    const marketRows = [['시장', opinion.market], ['업종', opinion.sector], ['기업', opinion.company]];
    find('#aw-pointa-market').replaceChildren(...marketRows.map(([label, value]) => {
      const box = document.createElement('div'); box.className = 'agent-narrative';
      const term = document.createElement('dt'); term.textContent = label;
      const description = document.createElement('dd'); description.textContent = cleanNarrative(value);
      box.append(term, description); return box;
    }));
    const buyLabel = opinion.buyAction === 'ADJUST' ? '조정 권고' : '유지 권고';
    const sellLabel = opinion.sellAction === 'ADJUST' ? '조정 권고' : '유지 권고';
    const rows = [
      ['첫 진입 하락폭', pct(POINT_A.policy.entryDip), pct(recommendation.entryDip), buyLabel],
      ['추가매수 간격', pct(POINT_A.policy.addStepPct), pct(recommendation.addStepPct), buyLabel],
      ...POINT_A.policy.weights.map((value, index) => ['매수 ' + (index + 1) + '차 비중', value + '%',
        (recommendation.weights?.[index] ?? value) + '%', buyLabel]),
      ...POINT_A.policy.targets.map((value, index) => ['분할익절 ' + (index + 1) + '차', '+' + pct(value),
        '+' + pct(recommendation.targets?.[index] ?? value), sellLabel]),
      ['6차 이후 손절', '가중평균 −' + pct(POINT_A.policy.stop), '변경 없음', '검토 범위 밖'],
    ];
    find('#aw-pointa-policy-rows').replaceChildren(...rows.map(values => {
      const tr = document.createElement('tr');
      for (const value of values) tr.insertCell().textContent = value;
      return tr;
    }));
    find('#aw-pointa-rationale').textContent = cleanNarrative(opinion.rationale);
    find('#aw-pointa-evidence').replaceChildren(...row.evidence.map(item => {
      const li = document.createElement('li');
      li.textContent = [item.date, item.label ?? item.kind,
        item.text ?? [item.value, item.unit].filter(value => value != null).join(' '),
        item.availableAt ? formatRecordTime(item.availableAt) : ''].filter(Boolean).join(' · ');
      for (const source of item.sources ?? [{url: item.url, title: item.source}]) {
        if (!source?.url?.startsWith('https://')) continue;
        const link = document.createElement('a'); link.href = source.url; link.target = '_blank';
        link.rel = 'noopener noreferrer'; link.textContent = source.title ?? '출처';
        li.append(' · ', link);
      }
      return li;
    }));
  }
  function renderJournal(sessions, rows) {
    journalSessions = Array.isArray(sessions) ? sessions : [];
    journalRows = Array.isArray(rows) ? rows : [];
    const byDateMode = new Map(journalRows.filter(row => row?.target_date
      && ['observed', 'retrospective'].includes(row.mode))
      .map(row => [row.target_date + '/' + row.mode, row]));
    const start = startDate.value, end = endDate.value, today = kstDate(Date.now());
    const visibleSessions = journalSessions.filter(day => day >= start && day <= end);
    const dates = [...new Set(visibleSessions)];
    if (journalReady && today >= start && today <= end && !dates.includes(today)) dates.push(today);
    dates.sort();
    const entries = dates.flatMap(day => ['observed', 'retrospective'].map(mode => ({
      date: day, mode, record: byDateMode.get(day + '/' + mode), isToday: day === today,
    })));
    if (journalReady && today >= start && today <= end && ticker.value === POINT_A.dataset.ticker) {
      entries.push({date: today, currentReview: reviewRow, isReview: true, isToday: true});
    }
    entries.sort((a, b) => a.date.localeCompare(b.date)
      || Number(Boolean(a.isReview)) - Number(Boolean(b.isReview))
      || (a.mode === b.mode ? 0 : a.mode === 'observed' ? -1 : 1));
    const fullRange = start === '2026-11-01' && end === today;
    const reviewMissing = visibleSessions.filter(day => day >= '2026-11-01' && day < today
      && !byDateMode.has(day + '/retrospective'));
    reviewButton.disabled = reviewing || !journalReady || Boolean(reviewError) || !visibleSessions.length
      || ticker.value !== POINT_A.dataset.ticker || !fullRange || reviewMissing.length > 0 || Boolean(reviewRow);
    reviewButton.textContent = reviewRow ? '오늘 검토 기록 저장됨' : '오늘 PointA 조정 필요 여부 판단';
    if (reviewError) find('#aw-pointa-review-status').textContent = reviewError;
    else if (ticker.value !== POINT_A.dataset.ticker) find('#aw-pointa-review-status').textContent = 'PointA 기준 데이터는 OCI홀딩스에만 연결되어 있습니다.';
    else if (!fullRange) find('#aw-pointa-review-status').textContent = '오늘 검토는 11월 1일부터 오늘까지 전체 기록이 선택되어야 합니다.';
    else if (reviewMissing.length) find('#aw-pointa-review-status').textContent = '과거 복원 기록 누락 ' + reviewMissing.length + '일 · 먼저 필요한 기록을 직접 생성하세요.';
    else if (!reviewing) find('#aw-pointa-review-status').textContent = reviewRow ? '저장된 검토 결과입니다.'
      : visibleSessions.length ? '과거 기록이 준비되었습니다. 오늘 정책 검토를 실행할 수 있습니다.' : '검토에 필요한 과거 시황 원장이 없습니다.';
    find('#aw-journal-rows').replaceChildren(...entries.map(entry => {
      const tr = document.createElement('tr');
      const row = entry.record;
      const opinion = entry.currentReview?.opinion ?? row?.opinion ?? {};
      const isGenerating = generatingDates.has(ticker.value + ':' + entry.date);
      const sourceLabel = entry.isReview ? 'PointA 검토' : row ? decisionModeLabel(row)
        : entry.mode === 'observed' ? '관측 모드' : '과거 복원 모드';
      const recordState = entry.isReview
        ? entry.currentReview ? '저장된 검토 결과' : '검토 기록 없음'
        : row ? (row.persisted === false || row.saved === false ? '저장 여부 미확인' : '조회된 기록')
          : entry.mode === 'observed' ? '관측 기록 없음' : isGenerating ? '복원 생성 중' : '복원 기록 없음';
      const action = entry.isReview
        ? entry.currentReview ? (opinion.action === 'KEEP' ? '유지 권고' : '조정 권고') : '검토 대기'
        : row ? opinion.action ? agentActionLabel(opinion.action, row.version) : '판단 미기록' : '—';
      const values = [entry.date, sourceLabel, recordState,
        shortNarrative(opinion.market ?? (entry.isReview ? '검토 후 표시' : '—')),
        shortNarrative(opinion.sector ?? '—'), shortNarrative(opinion.company ?? '—'), action];
      for (const value of values) tr.insertCell().textContent = value ?? '—';
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = entry.isReview ? (entry.currentReview ? '결과' : '검토')
        : row ? '조회' : entry.mode === 'observed' ? '기록 없음'
          : isGenerating ? '복원 생성 중…' : '과거 복원 생성';
      button.disabled = isGenerating || backfillActive
        || (entry.isReview && reviewButton.disabled) || (!entry.isReview && !row && entry.mode === 'observed');
      button.addEventListener('click', () => {
        if (entry.isReview) {
          setTab('policy', true);
          if (entry.currentReview) renderPolicyReview(entry.currentReview);
          else if (!reviewButton.disabled) reviewButton.click();
        } else if (row) {
          void openRecord(entry.date, row.mode, row.version);
        } else if (entry.mode === 'retrospective') {
          void generateDay(entry.date);
        }
      });
      tr.insertCell().append(button);
      return tr;
    }));
    const missing = visibleSessions.filter(day => !byDateMode.has(day + '/retrospective'));
    const restoredCount = journalRows.filter(row => row.mode === 'retrospective').length;
    const observedCount = journalRows.filter(row => row.mode === 'observed').length;
    const verifiedObserved = journalRows.filter(row => decisionModeLabel(row).startsWith('장전 실측')).length;
    const logged = visibleSessions.filter(day => byDateMode.has(day + '/retrospective')).length;
    find('#aw-a1-state').textContent = logged + '/' + visibleSessions.length + '일';
    coverage.hidden = !journalReady;
    coverage.textContent = '시황 원장 ' + visibleSessions.length + '거래일 · 관측 모드 기록 ' + observedCount
      + '건 · 과거 복원 기록 ' + restoredCount + '건 · 장전 실측 provenance 확인 ' + verifiedObserved + '건'
      + ' · 과거 복원 누락 ' + (missing.join(', ') || '없음');
    const backfill = find('#a1-backfill');
    backfill.disabled = backfillActive || !missing.length || !visibleSessions.length;
    backfill.textContent = backfillActive ? '과거 복원 생성 중…'
      : missing.length ? '누락 과거 복원 생성 · ' + missing.length + '일' : '과거 복원 기록 조회 완료';
  }
  const loadHistory = async () => {
    const symbol = ticker.value;
    const version = ++historySequence;
    try {
      const rows = await request({ticker: symbol, versions: 'all'});
      if (version === historySequence) {
        renderHistory(rows);
        find('#aw-history-status').textContent = rows.length ? '' : '저장된 판단 기록이 없습니다.';
      }
    } catch (error) {
      if (version === historySequence) find('#aw-history-status').textContent = error.message;
    }
  };
  const loadJournal = async ({quiet = false} = {}) => {
    const version = ++sequence;
    if (!quiet) {
      ++detailSequence;
      journalReady = false;
      reviewError = '';
      showDecision(null);
      renderPolicyReview(null);
      renderJournal([], []);
      find('#aw-history-rows').replaceChildren();
      find('#aw-history-status').textContent = '기록을 불러오는 중입니다.';
      void loadHistory();
      status.textContent = '시황 원장과 일별 판단 기록을 불러오는 중입니다.';
    }
    if (!startDate.value || !endDate.value || startDate.value > endDate.value) {
      status.textContent = '시작일과 종료일을 확인하세요.';
      return;
    }
    try {
      const symbol = ticker.value;
      const today = kstDate(Date.now());
      const [market, retrospectiveRows, observedRows, review] = await Promise.all([
        getResponse('market-intelligence?' + new URLSearchParams({ticker: symbol})).then(response => response.json()),
        request({ticker: symbol, start: startDate.value, end: endDate.value, mode: 'retrospective'}),
        request({ticker: symbol, start: startDate.value, end: endDate.value, mode: 'observed'}),
        symbol === POINT_A.dataset.ticker
          ? getResponse('agent-policy-reviews?' + new URLSearchParams({ticker: symbol, date: today}))
            .then(response => response.json()).then(rows => ({row: Array.isArray(rows) ? rows[0] : null}))
            .catch(error => ({error: error.message}))
          : {},
      ]);
      if (version !== sequence) return;
      journalReady = true;
      reviewError = review.error ? '오늘 PointA 검토 조회 실패 · ' + review.error : '';
      const recentAvailability = Array.isArray(market?.recentAvailability) ? market.recentAvailability : [];
      const sessions = recentAvailability.filter(day => day?.archive && day.date < today
        && day.date >= startDate.value && day.date <= endDate.value).map(day => day.date).sort();
      const rows = [...(Array.isArray(observedRows) ? observedRows : []),
        ...(Array.isArray(retrospectiveRows) ? retrospectiveRows : [])];
      renderPolicyReview(review.row ?? null);
      renderJournal(sessions, rows);
      find('#aw-context').textContent = '읽기 전용 조회 · 관측 모드와 과거 복원 기록을 따로 표시합니다.';
      if (!quiet) status.textContent = sessions.length ? '보관 시황이 있는 거래일 ' + sessions.length + '일을 확인했습니다.'
        : '선택한 종목과 기간에 보관된 일별 시황 자료가 없습니다.';
    } catch (error) {
      if (version === sequence) status.textContent = error.message ?? '일별 시황 기록을 불러오지 못했습니다.';
    }
  };
  const openRecord = async (day, kind = 'retrospective', agentVersion) => {
    const detailVersion = ++detailSequence;
    showDecision(null);
    syncContext(day, kind);
    try {
      const params = {ticker: ticker.value, date: day, mode: kind};
      if (agentVersion) params.version = agentVersion;
      const [row] = await request(params);
      if (detailVersion === detailSequence) showDecision(row);
    } catch (error) {
      if (detailVersion === detailSequence) status.textContent = error.message;
    }
  };
  const a1Requests = new Map();
  function saveDay(symbol, day) {
    const key = symbol + ':' + day;
    if (!a1Requests.has(key)) {
      const pending = (async () => {
        await ensureA1Days(symbol, [day], message => { status.textContent = day + ' ' + message; });
        const rows = await request({ticker: symbol, date: day, mode: 'retrospective'}, {
          signal: AbortSignal.timeout(25_000),
        });
        const row = rows.find(item => item.target_date === day);
        if (!row) throw new Error(day + ' A1-v2 판단이 저장되지 않았습니다.');
        return row;
      })().finally(() => a1Requests.delete(key));
      a1Requests.set(key, pending);
    }
    return a1Requests.get(key);
  }
  async function generateDay(day) {
    const symbol = ticker.value, key = symbol + ':' + day, context = contextKey(), version = ++detailSequence;
    if (generatingDates.has(key)) return;
    generatingDates.add(key);
    status.textContent = day + ' 거래일 장전 판단을 생성하고 있습니다.';
    renderJournal(journalSessions, journalRows);
    try {
      const row = await saveDay(symbol, day);
      if (contextKey() !== context) return;
      await loadJournal({quiet: true});
      if (contextKey() !== context) return;
      void loadHistory();
      if (detailSequence === version) {
        syncContext(day, 'retrospective');
        showDecision(row);
        status.textContent = day + ' 장전 판단을 저장했습니다.';
      }
    } catch (error) {
      if (contextKey() === context) status.textContent = day + ' · ' + error.message;
    } finally {
      generatingDates.delete(key);
      if (contextKey() === context) renderJournal(journalSessions, journalRows);
    }
  }
  find('#a1-refresh').addEventListener('click', () => {
    void loadJournal();
    void loadSavedPlan();
  });
  ticker.addEventListener('change', () => {
    resetPlan();
    find('#aw-sim-result').hidden = true;
    find('#aw-sim-coverage').hidden = true;
    find('#a1-run-status').textContent = ticker.value === POINT_A.dataset.ticker ? '' : 'PointA 재생은 OCI홀딩스를 선택하세요.';
    find('#a1-run-simulation').disabled = ticker.value !== POINT_A.dataset.ticker;
    void loadJournal();
  });
  for (const input of [startDate, endDate]) input.addEventListener('change', () => void loadJournal());
  find('#a1-backfill').addEventListener('click', async () => {
    const pending = journalSessions.filter(day => !journalRows.some(row => row.target_date === day
      && row.mode === 'retrospective'));
    const symbol = ticker.value;
    backfillActive = true;
    const controls = [ticker, startDate, endDate, find('#a1-refresh')];
    for (const control of controls) control.disabled = true;
    renderJournal(journalSessions, journalRows);
    try {
      await ensureA1Days(symbol, pending, message => { status.textContent = message; });
      await loadJournal({quiet: true});
      status.textContent = '선택한 기간의 일별 판단을 모두 저장했습니다.';
    } catch (error) {
      status.textContent = error.message;
    } finally {
      backfillActive = false;
      for (const control of controls) control.disabled = false;
      ticker.disabled = simulating;
      renderJournal(journalSessions, journalRows);
      void loadHistory();
    }
  });
  reviewButton.addEventListener('click', async () => {
    const context = contextKey();
    let failure = '';
    reviewing = true;
    renderJournal(journalSessions, journalRows);
    find('#aw-pointa-review-status').textContent = '오늘 시황과 한 달간의 일별 기록을 PointA 정책과 비교하고 있습니다.';
    try {
      const response = await getResponse('agent-policy-reviews?' + new URLSearchParams({ticker: ticker.value}), {
        method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({ticker: ticker.value}),
        signal: AbortSignal.timeout(60_000),
      });
      const row = await response.json();
      if (!response.ok) throw new Error(row.message ?? '오늘 PointA 정책 검토를 완료하지 못했습니다.');
      if (context !== contextKey()) return;
      renderPolicyReview(row);
      find('#aw-pointa-review-status').textContent = '오늘 검토를 저장했습니다. PointA 기준 정책은 그대로 유지됩니다.';
      await loadJournal({quiet: true});
    } catch (error) {
      failure = error.message;
    } finally {
      reviewing = false;
      renderJournal(journalSessions, journalRows);
      if (failure && context === contextKey()) find('#aw-pointa-review-status').textContent = failure;
    }
  });
  const planInput = () => ({ticker: ticker.value, date: planDate.value, mode: planMode.value,
    policy: availablePolicies.find(policy => policy.id === selection.value)});
  const planRequests = new Map();
  let planSequence = 0;
  const plan = input => {
    const body = JSON.stringify(input);
    if (!planRequests.has(body)) {
      const pending = (async () => {
        if (input.mode === 'retrospective' && input.ticker === POINT_A.dataset.ticker
            && input.policy?.id === POINT_A.policy.id) {
          await ensureA1Days(input.ticker, [input.date],
            message => { planStatus.textContent = input.date + ' ' + message; });
          await ensureOrderPlanDays(input.ticker, [input.date], input.policy,
            message => { planStatus.textContent = input.date + ' ' + message; });
          const version = await orderPlanVersionFor(input.policy);
          const rows = await loadPlanRows(input.ticker, input.date, input.date, input.mode, true, version);
          const row = rows.find(item => item.target_date === input.date && item.version === version);
          if (!row) throw new Error(input.date + ' 선택한 정책의 PointA L4 계획이 저장되지 않았습니다.');
          return {...row, adjustment: row.adjustment ?? adjustedLadder(input.policy, row.opinion)};
        }
        const response = await getResponse('agent-order-plans', {
          method: 'POST', headers: {'Content-Type': 'application/json'},
          signal: AbortSignal.timeout(55_000), body,
        });
        const row = await response.json();
        if (!response.ok) throw new Error(row.message ?? '장전 주문 계획을 생성하지 못했습니다.');
        return row;
      })().finally(() => planRequests.delete(body));
      planRequests.set(body, pending);
    }
    return planRequests.get(body);
  };
  function renderPlanRow(row, input, saveState) {
    const action = row?.opinion?.action ? agentActionLabel(row.opinion.action, row.version) : '판단 미기록';
    let adjustment = row?.adjustment;
    if (!adjustment && row?.opinion && input.policy) {
      try { adjustment = adjustedLadder(input.policy, row.opinion); } catch { adjustment = null; }
    }
    const version = row?.version ?? 'L4 버전 미확인';
    const mode = row?.mode ?? input.mode;
    const displayRow = {...row, mode};
    planStatus.textContent = [row?.target_date ?? input.date, knownMode(mode), version,
      decisionModeLabel(displayRow), saveState, '저장 시각 ' + (timestampText(row?.created_at) ?? '미기록')].join(' · ');
    find('#aw-order-plan-state').textContent = saveState + ' · ' + version + ' · ' + action;
    if (!adjustment) {
      planDetail.hidden = true;
      find('#aw-diff').hidden = true;
      return;
    }
    const percent = value => Number.isFinite(value) ? pct(value) : '—';
    const weights = Array.isArray(adjustment.weights) ? adjustment.weights : [];
    const targets = Array.isArray(adjustment.targets) ? adjustment.targets : [];
    const entries = [['첫 주문 하락폭', percent(adjustment.entryDip)],
      ['추가 주문 간격', percent(adjustment.spacing)],
      ['7단계 매수 비중', weights.length ? weights.map(value => value + '%').join(' / ') : '—'],
      ['익절 목표', targets.length ? targets.map(percent).join(' / ') : '—'],
      ['판단 근거', row?.opinion?.rationale ?? '저장된 판단 근거가 없습니다.']];
    planDetail.replaceChildren(...entries.map(([label, value]) => {
      const box = document.createElement('div');
      if (label === '판단 근거') box.className = 'agent-narrative';
      const term = document.createElement('dt');
      const description = document.createElement('dd');
      term.textContent = label;
      description.textContent = value;
      box.append(term, description);
      return box;
    }));
    planDetail.hidden = false;
    const diff = find('#aw-diff');
    diff.replaceChildren();
    const heading = document.createElement('h3');
    heading.textContent = '기준 정책 / 조정 후';
    diff.append(heading);
    const table = document.createElement('table');
    const base = input.policy;
    const rows = [['항목', 'Base', 'L4'],
      ['첫 진입폭', percent(base?.entryDip), percent(adjustment.entryDip)],
      ['추가 간격', percent(base?.addStepPct), percent(adjustment.spacing)],
      ...(Array.isArray(base?.weights) ? base.weights.map((value, index) =>
        ['매수 ' + (index + 1) + '차 비중', value + '%', Number.isFinite(weights[index]) ? weights[index] + '%' : '—']) : []),
      ...(Array.isArray(targets) ? targets.map((target, index) =>
        ['익절 ' + (index + 1), Number.isFinite(base?.targets?.[index]) ? percent(base.targets[index]) : '—', percent(target)]) : [])];
    for (const values of rows) {
      const tr = table.insertRow();
      for (const value of values) tr.insertCell().textContent = value;
    }
    diff.append(table);
    diff.hidden = false;
  }
  async function loadSavedPlan() {
    const requestId = ++planSequence;
    const input = planInput();
    if (!input.date || !input.policy) {
      resetPlan();
      planStatus.textContent = '날짜와 정책을 선택하세요.';
      return;
    }
    planStatus.textContent = input.date + ' · ' + knownMode(input.mode) + ' · 저장된 L4 계획 조회 중';
    try {
      const version = await orderPlanVersionFor(input.policy);
      const rows = await loadPlanRows(input.ticker, input.date, input.date, input.mode, true, version);
      if (requestId !== planSequence || JSON.stringify(input) !== JSON.stringify(planInput())) return;
      const row = rows.find(item => item.target_date === input.date && item.mode === input.mode
        && item.version === version);
      if (!row) {
        planDetail.hidden = true;
        find('#aw-diff').hidden = true;
        find('#aw-order-plan-state').textContent = rows.length ? '선택 버전 저장 기록 없음' : '저장된 L4 기록 없음';
        planStatus.textContent = rows.length
          ? input.date + ' · ' + knownMode(input.mode) + ' · 선택한 정책 버전 저장 기록 없음'
          : input.date + ' · ' + knownMode(input.mode) + ' · 저장된 L4 계획 없음 · 조회는 생성하지 않습니다.';
        return;
      }
      renderPlanRow(row, input, '저장 조회 확인');
    } catch (error) {
      if (requestId !== planSequence) return;
      planDetail.hidden = true;
      find('#aw-diff').hidden = true;
      find('#aw-order-plan-state').textContent = 'L4 조회 실패';
      planStatus.textContent = input.date + ' · ' + knownMode(input.mode) + ' · L4 저장 기록 조회 실패 · ' + error.message;
    }
  }
  function resetPlan() {
    planSequence += 1;
    planStatus.textContent = '';
    planDetail.hidden = true;
    find('#aw-diff').hidden = true;
    find('#aw-order-plan-state').textContent = '저장 기록 미확인';
  }
  planDate.max = endDate.value;
  planForm.addEventListener('change', () => {
    resetPlan();
    void loadSavedPlan();
  });
  find('#aw-load-saved-plan').addEventListener('click', () => void loadSavedPlan());
  planForm.addEventListener('submit', async event => {
    event.preventDefault();
    const input = planInput();
    const requestId = ++planSequence;
    const button = planForm.querySelector('button[type="submit"]');
    button.disabled = true;
    planDetail.hidden = true;
    planStatus.textContent = input.date + ' · ' + knownMode(input.mode) + ' · 사용자가 요청한 L4 계획 생성 중입니다.';
    try {
      const responseRow = await plan(input);
      if (requestId !== planSequence || JSON.stringify(input) !== JSON.stringify(planInput())) return;
      let savedRow = null;
      let saveState = '저장 여부 미확인';
      try {
        const version = await orderPlanVersionFor(input.policy);
        const rows = await loadPlanRows(input.ticker, input.date, input.date, input.mode, true, version);
        if (requestId !== planSequence || JSON.stringify(input) !== JSON.stringify(planInput())) return;
        savedRow = rows.find(item => item.target_date === input.date && item.mode === input.mode
          && item.version === version) ?? null;
        saveState = savedRow ? '저장 확인됨' : '저장 조회 결과 없음';
      } catch {
        saveState = '저장 여부 미확인 · 저장 조회 실패';
      }
      if (requestId !== planSequence || JSON.stringify(input) !== JSON.stringify(planInput())) return;
      renderPlanRow(savedRow ?? responseRow, input, saveState);
    } catch (error) {
      if (requestId === planSequence && JSON.stringify(input) === JSON.stringify(planInput())) {
        planStatus.textContent = input.date + ' · ' + knownMode(input.mode) + ' · ' + error.message;
      }
    } finally {
      button.disabled = false;
    }
  });
  void loadSavedPlan();
  const simulate = find('#a1-simulate');
  let pendingRun;
  simulate.addEventListener('submit', async event => {
    event.preventDefault();
    const button = simulate.querySelector('button');
    const runStatus = find('#a1-run-status');
    const {start, end, capital} = Object.fromEntries(new FormData(simulate));
    const prepare = simulate.elements.prepare.checked;
    const symbol = POINT_A.dataset.ticker;
    const mode = 'retrospective';
    const policy = {...POINT_A.policy};
    let journalChanged = false;
    if (button.disabled) return;
    simulating = true;
    ticker.disabled = true;
    for (const control of simulate.elements) control.disabled = true;
    find('#aw-sim-result').hidden = true;
    find('#aw-sim-coverage').hidden = true;
    runStatus.textContent = '저장된 분봉의 거래일을 확인하는 중입니다.';
    try {
      if (start > end) throw new Error('시작일과 종료일을 확인하세요.');
      if (ticker.value !== symbol) throw new Error('PointA 블라인드 테스트는 OCI홀딩스 기준입니다.');
      const dataResponse = await getResponse('minute-dataset?' + new URLSearchParams({ticker: symbol}));
      const datasetId = dataResponse.headers.get('X-Dataset-Id');
      if (!datasetId) throw new Error('선택한 종목의 분봉 데이터를 확인할 수 없습니다.');
      const {sessions} = await dataResponse.json();
      if (!sessions?.length) throw new Error('저장된 분봉 거래일이 없습니다.');
      const selectedDays = sessions.map(([day]) => day).filter(day => day >= start && day <= end);
      if (!selectedDays.length) throw new Error('선택 구간에 분봉 거래일이 없습니다. 저장 구간은 '
        + sessions[0][0] + ' ~ ' + sessions.at(-1)[0] + '입니다.');
      const marketResponse = await getResponse('market-intelligence?' + new URLSearchParams({ticker: symbol}));
      const marketAvailability = await marketResponse.json();
      if (!marketResponse.ok) throw new Error(marketAvailability.message ?? '장전 시황 원장 범위를 확인할 수 없습니다.');
      const archivedDays = new Set((marketAvailability.recentAvailability ?? [])
        .filter(item => item.archive && item.date < now).map(item => item.date));
      const firstMissingArchive = selectedDays.findIndex(day => !archivedDays.has(day));
      const coveredDays = selectedDays.slice(0, firstMissingArchive < 0 ? selectedDays.length : firstMissingArchive);
      if (!coveredDays.length) throw new Error('선택 구간의 첫 거래일부터 장전 시황 원장이 없습니다. 블라인드 Agentic 재생을 시작할 수 없습니다.');
      const omittedDays = selectedDays.slice(coveredDays.length);
      const warmupDay = sessions[0][0] === coveredDays[0] ? coveredDays.shift() : null;
      if (!coveredDays.length) throw new Error('매매 시작일 전 기준가를 만들 분봉 거래일이 없습니다.');
      const requiredDays = coveredDays;
      const effectiveStart = requiredDays[0], effectiveEnd = requiredDays.at(-1);
      const coverage = find('#aw-sim-coverage'); coverage.hidden = false;
      coverage.textContent = '요청 ' + start + ' ~ ' + end + ' · 원장·분봉 보유 ' + selectedDays.length
        + '거래일 · 실행 ' + effectiveStart + ' ~ ' + effectiveEnd
        + (warmupDay ? ' · ' + warmupDay + '은 전일 기준가 계산용' : '')
        + (omittedDays.length ? ' · 장전 원장 없는 이후 ' + omittedDays.slice(0, 5).join(', ')
          + (omittedDays.length > 5 ? ' 외 ' + (omittedDays.length - 5) + '일' : '') + ' 제외' : '')
        + ' · dataset ' + datasetId.slice(0, 12);
      const noAnchor = sessions.filter(([day], index) => day >= effectiveStart && day <= effectiveEnd
        && (!index || !continuousSessionBounds(sessions[index - 1][1]))).map(([day]) => day);
      if (noAnchor.length) throw new Error('전일 마감 기준가가 없는 거래일 · ' + noAnchor.join(', ')
        + ' · 앞선 거래일 분봉을 보충하거나 실행 구간을 변경하세요.');
      const plansResponse = await getResponse('agent-order-plans?' + new URLSearchParams({ticker: symbol,
        start: effectiveStart, end: effectiveEnd, mode}));
      const planRows = await plansResponse.json();
      const a1Rows = await request({ticker: symbol, start: effectiveStart, end: effectiveEnd, mode});
      const missingA1 = requiredDays.filter(day => !a1Rows.some(row => row.target_date === day));
      if (missingA1.length && !prepare) throw new Error('장전 A1-v2 판단 누락 · ' + missingA1.join(', '));
      await ensureA1Days(symbol, missingA1, message => { runStatus.textContent = message; });
      if (missingA1.length) journalChanged = true;
      const missingPlans = requiredDays.filter(day => !planRows.some(row => row.target_date === day));
      if (missingPlans.length && !prepare) throw new Error('PointA 일별 주문 계획 누락 · ' + missingPlans.join(', '));
      await ensureOrderPlanDays(symbol, missingPlans, policy, message => { runStatus.textContent = message; });
      runStatus.textContent = '분봉 체결을 재생하고 결과를 저장하는 중입니다.';
      const input = {ticker: symbol, datasetId, start: effectiveStart, end: effectiveEnd, scope: 'all', policy,
        orderPlanMode: mode, strictOrderPlans: true, initialCapital: Number(capital)};
      const payload = JSON.stringify(input);
      if (pendingRun?.payload !== payload) pendingRun = {id: crypto.randomUUID(), payload};
      const id = pendingRun.id;
      if (!pendingRun.saved) {
        const response = await getResponse('simulation-runs', {
          method: 'POST', headers: {'Content-Type': 'application/json'}, signal: AbortSignal.timeout(55_000),
          body: JSON.stringify({id, ...input}),
        });
        const saved = await response.json();
        if (saved.id !== id) throw new Error('저장한 실행 번호를 확인할 수 없습니다.');
        pendingRun.saved = true;
        window.dispatchEvent(new Event('simulation-history-updated'));
      }
      const resultResponse = await getResponse('simulation-runs?id=' + encodeURIComponent(id));
      const run = await resultResponse.json();
      if (!resultResponse.ok) throw new Error(run.message ?? '저장한 결과를 다시 읽지 못했습니다.');
      renderBlindSimulation(id, run);
      pendingRun = null;
      runStatus.textContent = '엄격 블라인드 재생 결과를 저장하고 아래에 표시했습니다.';
    } catch (error) {
      runStatus.textContent = error.message;
      if (pendingRun?.saved) {
        const link = document.createElement('a');
        link.href = '#results/' + encodeURIComponent(pendingRun.id);
        link.textContent = '저장된 실행 기록 열기';
        runStatus.append(' · ', link);
      }
    } finally {
      if (journalChanged) {
        void loadJournal({quiet: true});
        void loadHistory();
      }
      simulating = false;
      ticker.disabled = backfillActive;
      for (const control of simulate.elements) control.disabled = false;
    }
  });
  void loadJournal();
  mountPointB(getResponse);
}

function pointBModeLabel(mode) {
  if (mode === 'observed') return '관측 모드';
  if (mode === 'retrospective') return '과거 복원';
  return '모드 미확인';
}

function pointBCount(value) {
  return Number.isFinite(value) ? String(value) : '미확인';
}

function pointBPercent(value) {
  return Number.isFinite(value) ? Number(value).toFixed(2) + '%' : '—';
}

function renderPointBResult(record) {
  const status = find('#point-b-result-status');
  const metadata = find('#point-b-result-meta');
  const rows = find('#point-b-comparison-rows');
  const gaps = find('#point-b-gaps');
  const dailyRows = find('#point-b-daily-rows');
  const dateInput = find('#point-b-date');
  find('#point-b-coverage-status').textContent = record?.status ?? 'UNVERIFIED';
  find('#point-b-source-state').textContent = pointBSourceLabel(record);
  find('#point-b-save-state').textContent = !record ? '저장 여부 미확인'
    : record.persisted === true ? '저장됨'
      : record.persisted === false ? '저장 안 됨' : '저장 여부 미확인';
  find('#point-b-version-state').textContent = record?.policyVersion ?? '정책 버전 미확인';
  if (!record) {
    metadata.textContent = '저장된 Point B 결과가 없습니다.';
    rows.replaceChildren();
    gaps.textContent = '커버리지 미확인 · 손익과 차이는 —';
    dateInput.value = '';
    dateInput.removeAttribute('min');
    dateInput.removeAttribute('max');
    dailyRows.replaceChildren();
    status.textContent = '조회 결과 없음 · 새 기록은 사용자가 오프라인 재생을 직접 요청해야 합니다.';
    return;
  }
  const savedAt = timestampText(record.createdAt) ?? '미기록';
  metadata.textContent = [
    'run ' + (record.id ?? 'ID 미기록'),
    record.scope ? '범위 ' + record.scope : '범위 미확인',
    record.stress === true ? '강화 비용' : record.stress === false ? '기본 비용' : '비용 모드 미확인',
    '모드 ' + pointBModeLabel(record.mode),
    '저장 시각 ' + savedAt,
    'snapshot ' + (record.snapshotId ?? '미연결'),
    'packet ' + (record.packetId ?? '미연결'),
    'request SHA-256 ' + (record.requestSha256 ?? '미연결'),
    'response SHA-256 ' + (record.responseSha256 ?? '미연결'),
  ].join(' · ');
  const coverage = record.coverage;
  const coverageText = '커버리지 ' + record.status
    + ' · 예상 ' + pointBCount(coverage.expected)
    + ' · 실측 ' + pointBCount(coverage.observed)
    + ' · 합성 ' + pointBCount(coverage.simulated)
    + ' · 누락 ' + pointBCount(coverage.missing);
  gaps.textContent = coverageText + (record.status === 'ON'
    ? ' · 장전 입력 커버리지 검증 완료'
    : record.rawCoverageStatus === 'ON'
      ? ' · 원본은 ON 표기지만 모드·출처 근거가 부족해 UNVERIFIED · B ON 손익과 ON−OFF 차이는 —'
      : ' · B ON 손익과 ON−OFF 차이는 미검증 상태라 —로 표시');
  const difference = Number.isFinite(record.differencePctPoints)
    ? (record.differencePctPoints > 0 ? '+' : '') + record.differencePctPoints.toFixed(2) + '%p' : '—';
  const metrics = [
    ['B OFF · Point B 기준 정책', record.offVersion ?? '버전 미확인',
      pointBPercent(record.off.netPct), pointBCount(record.off.orders), pointBCount(record.off.completed), record.status],
    ['B ON · Agentic 판단 적용', record.onVersion ?? '버전 미확인',
      pointBPercent(record.on.netPct), pointBCount(record.on.orders), pointBCount(record.on.completed), record.status],
    ['B ON − B OFF', '같은 재생 구간', difference, '—', '—', record.status],
  ];
  rows.replaceChildren(...metrics.map(values => {
    const tr = document.createElement('tr');
    for (const value of values) tr.insertCell().textContent = value ?? '—';
    return tr;
  }));
  const days = Array.isArray(record.daily) ? record.daily.filter(day => typeof day?.date === 'string') : [];
  const dates = days.map(day => day.date).sort();
  dateInput.min = dates[0] ?? '';
  dateInput.max = dates.at(-1) ?? '';
  if (!dates.includes(dateInput.value)) dateInput.value = dates.at(-1) ?? '';
  const selected = days.find(day => day.date === dateInput.value);
  if (!selected) {
    dailyRows.replaceChildren(emptyTableRow(5, '선택한 거래일의 Point B 기록이 없습니다.'));
  } else {
    const source = pointBSourceLabel({...record, ...selected, mode: selected.mode ?? record.mode,
      status: selected.status ?? record.status});
    const lineage = ['snapshot ' + (selected.snapshotId ?? '미연결'),
      'packet ' + (selected.packetId ?? '미연결')].join(' · ');
    const values = [selected.date, pointBModeLabel(selected.mode ?? record.mode),
      selected.status ?? 'UNVERIFIED', source, lineage];
    const tr = document.createElement('tr');
    for (const value of values) tr.insertCell().textContent = value;
    dailyRows.replaceChildren(tr);
  }
  status.textContent = record.synthetic
    ? '합성 fixture 결과 · 장전 실측이나 성과로 표시하지 않습니다.'
    : record.status === 'ON' ? '저장된 비교 결과를 조회했습니다.'
      : '저장된 결과를 조회했습니다. UNVERIFIED 구간에는 ON 손익과 차이를 표시하지 않습니다.';
}

function emptyTableRow(columns, message) {
  const row = document.createElement('tr');
  const cell = document.createElement('td');
  cell.colSpan = columns;
  cell.textContent = message;
  row.append(cell);
  return row;
}

function mountPointB(getResponse) {
  const scope = find('#point-b-scope');
  const stress = find('#point-b-stress');
  const refresh = find('#point-b-refresh');
  const replay = find('#point-b-replay');
  const retry = find('#point-b-retry');
  const status = find('#point-b-status');
  let lastRecord = null;
  const controller = createPointBReplayController(getResponse, state => {
    if (state.state === 'loaded' || state.state === 'empty') lastRecord = state.record ?? null;
    renderPointBResult(state.record ?? lastRecord);
    refresh.disabled = replay.disabled = state.state === 'loading';
    retry.hidden = state.state !== 'error';
    if (state.state === 'loading') {
      status.textContent = state.action === 'replay'
        ? '저장된 입력을 사용해 오프라인 비교를 실행하고 있습니다.'
        : '저장된 Point B 결과를 읽는 중입니다.';
    } else if (state.state === 'error') {
      status.textContent = '조회/재생 실패 · ' + state.error.message + ' · 다시 시도할 수 있습니다.';
    } else if (state.state === 'blocked') {
      status.textContent = '재생 차단 · ' + state.error.message;
    } else if (state.state === 'empty') {
      status.textContent = '저장된 Point B 결과가 없습니다. 조회는 입력을 생성하거나 저장하지 않습니다.';
    } else if (state.state === 'loaded') {
      status.textContent = state.action === 'replay'
        ? '오프라인 재생을 마쳤습니다. 저장 여부는 결과 상태에 표시합니다.'
        : '저장된 Point B 결과 조회 완료.';
    }
  });
  const input = () => ({scope: scope.value || 'all', stress: stress.checked === true});
  const refreshSaved = () => controller.read(input());
  refresh.addEventListener('click', () => void refreshSaved());
  retry.addEventListener('click', () => void refreshSaved());
  scope.addEventListener('change', () => void refreshSaved());
  stress.addEventListener('change', () => void refreshSaved());
  find('#point-b-date').addEventListener('change', () => renderPointBResult(lastRecord));
  replay.addEventListener('click', () => void controller.replay(input()));
  void refreshSaved();
}

function renderBlindSimulation(id, run) {
  const result = run?.result ?? {};
  const comparison = result.orderPlanComparison ?? {};
  const summary = run?.summary ?? {};
  const missing = Array.isArray(comparison.missing) ? comparison.missing : [];
  const noAnchor = Array.isArray(comparison.noAnchor) ? comparison.noAnchor : [];
  const covered = Number.isFinite(comparison.covered) ? comparison.covered : null;
  const expected = Number.isFinite(comparison.expected) ? comparison.expected : null;
  const complete = comparison.strict === true && missing.length === 0
    && covered !== null && expected !== null && covered === expected && noAnchor.length === 0;
  const percent = value => complete && Number.isFinite(value) ? Number(value).toFixed(2) + '%' : '—';
  const ratio = value => complete && Number.isFinite(value) ? Number(value).toFixed(2) : '—';
  find('#aw-sim-result').hidden = false;
  find('#aw-sim-detail-link').href = '#results/' + encodeURIComponent(id);
  find('#aw-sim-result-meta').textContent = [
    summary.ticker ?? '종목 미확인',
    summary.start && summary.end ? summary.start + ' ~ ' + summary.end : '기간 미확인',
    '모드 ' + knownMode(comparison.mode),
    'A1 ' + (comparison.agentVersion ?? '버전 미확인'),
    'L4 ' + (comparison.version ?? '버전 미확인'),
    'dataset ' + (result.datasetId ?? '미상'),
  ].join(' · ');
  find('#aw-sim-save-state').textContent = run?.id === id
    ? '저장 결과 재조회 확인 · 저장 시각 ' + (timestampText(run.created_at) ?? '미기록')
    : '저장 여부 미확인 · 저장 시각 ' + (timestampText(run?.created_at) ?? '미기록');
  find('#aw-sim-result-coverage').textContent = '계획 커버리지 '
    + (covered === null ? '미확인' : covered) + '/' + (expected === null ? '미확인' : expected)
    + '일 · 엄격 모드 ' + (comparison.strict === true ? '통과' : '미통과')
    + ' · 누락 ' + (missing.join(', ') || '없음')
    + (noAnchor.length ? ' · 전일 기준가 누락 ' + noAnchor.join(', ') : '')
    + ' · 최종 계획 매수 차단 ' + (Array.isArray(comparison.blockedDays) ? comparison.blockedDays.length : '미확인') + '일'
    + (complete ? '' : ' · 자료가 불완전해 성과 수치는 —');
  const metrics = [
    ['청산 기준 수익률', percent(result.metrics?.liquidatedNet)],
    ['완료 거래', complete && Number.isFinite(result.trades?.length) ? result.trades.length : '—'],
    ['최대 낙폭', percent(result.metrics?.drawdown)],
    ['미청산 포지션', complete && result.metrics?.openPosition !== undefined ? (result.metrics.openPosition ? '있음' : '없음') : '—'],
  ];
  find('#aw-sim-result-metrics').replaceChildren(...metrics.map(([label, value]) => {
    const box = document.createElement('div'), term = document.createElement('dt'), detail = document.createElement('dd');
    term.textContent = label;
    detail.textContent = value ?? '—';
    box.append(term, detail);
    return box;
  }));
  const candidates = [
    ...(comparison.pure ? [['A · 원본 PointA', comparison.pure]] : []),
    ...(comparison.off ? [['A · 지정가 OFF', comparison.off]] : []),
    ...(comparison.a1 ? [['A1-v2 · A 지정가 하방 회피', comparison.a1]] : []),
    ...(comparison.on ? [['L4-v3 · Agentic 지정가 조정', comparison.on]] : []),
  ];
  find('#aw-sim-comparison-rows').replaceChildren(...candidates.map(([label, values]) => {
    const tr = document.createElement('tr');
    for (const value of [label, percent(values?.net), percent(values?.drawdown),
      complete && Number.isFinite(values?.count) ? values.count : '—',
      percent(values?.win), percent(values?.averageWin), percent(values?.averageLoss), ratio(values?.payoffRatio)]) {
      tr.insertCell().textContent = value ?? '—';
    }
    return tr;
  }));
  const records = Array.isArray(comparison.records) ? comparison.records : [];
  find('#aw-sim-plan-rows').replaceChildren(...records.map(row => {
    const tr = document.createElement('tr');
    const adjustment = row.adjustment ?? {};
    const values = [row.target_date ?? '날짜 미상', decisionModeLabel(row),
      row.a1Version ?? 'A1 버전 미확인', row.version ?? 'L4 버전 미확인',
      row.opinion?.a1Action || row.opinion?.action
        ? agentActionLabel(row.opinion.a1Action ?? row.opinion.action, row.a1Version) : '판단 미기록',
      row.opinion?.action ? agentActionLabel(row.opinion.action, row.version) : '판단 미기록',
      Number.isFinite(adjustment.entryDip) ? '−' + percent(adjustment.entryDip) : '—',
      Number.isFinite(adjustment.spacing) ? percent(adjustment.spacing) : '—',
      Array.isArray(adjustment.weights) ? adjustment.weights.map(weight => weight + '%').join(' / ') : '—',
      Array.isArray(adjustment.targets) ? adjustment.targets.map(target => '+' + percent(target)).join(' / ') : '—',
      shortNarrative(row.opinion?.rationale) ?? '—'];
    for (const value of values) tr.insertCell().textContent = value;
    return tr;
  }));
  const events = Array.isArray(result.events) ? result.events.filter(event => event.side === 'buy' || event.side === 'sell') : [];
  find('#aw-sim-trade-rows').replaceChildren(...events.map(event => {
    const tr = document.createElement('tr');
    const values = [event.date ?? '날짜 미상', event.time ?? '시각 미상',
      event.side === 'buy' ? '매수' : '매도', event.reason ?? '사유 미기록',
      Number.isFinite(event.price) ? Number(event.price).toLocaleString('ko-KR') + '원' : '—',
      Number.isFinite(event.shares) ? Number(event.shares).toLocaleString('ko-KR') : '—',
      event.side === 'sell' && Number.isFinite(event.realizedPnl) ? Number(event.realizedPnl).toLocaleString('ko-KR') + '원' : '—',
      event.decisionId ?? event.priceDecisionId ?? 'PointA 체결 규칙'];
    for (const value of values) tr.insertCell().textContent = value;
    return tr;
  }));
}
const pct = value => Number(value.toFixed(3)) + '%';

export function renderAgentComparison(result, percentage, ratio) {
  find('#a1-comparison').hidden = !result;
  const version = typeof result?.version === 'string' ? result.version : '';
  const orderPlan = [PLAN_VERSION, ...LEGACY_PLAN_VERSIONS]
    .some(candidate => version === candidate || version.startsWith(candidate + ':'));
  find('#l4-result-plans').hidden = !orderPlan;
  if (!result) return;
  const mode = result.mode;
  const covered = Number.isFinite(result.covered) ? result.covered : null;
  const expected = Number.isFinite(result.expected) ? result.expected : null;
  const missing = Array.isArray(result.missing) ? result.missing : [];
  const blockedDays = Array.isArray(result.blockedDays) ? result.blockedDays : [];
  const noAnchor = Array.isArray(result.noAnchor) ? result.noAnchor : [];
  const difference = Number.isFinite(result.difference) ? result.difference : null;
  const complete = covered !== null && expected !== null && covered === expected
    && missing.length === 0 && noAnchor.length === 0
    && result.synthetic !== true && !['fixture', 'synthetic'].includes(result.sourceClass);
  const modeText = decisionModeLabel({mode, sourceClass: result.sourceClass, synthetic: result.synthetic});
  const differenceText = complete && difference !== null
    ? (difference > 0 ? '+' : '') + difference.toFixed(2) + '%p' : '—';
  const a1Version = result.agentVersion ?? result.a1Version ?? 'A1 버전 미확인';
  find('#a1-comparison-coverage').textContent = modeText + ' · A1 ' + a1Version
    + (orderPlan ? ' · L4 ' + (version || '버전 미확인') : '')
    + ' · 커버리지 ' + (covered ?? '미확인') + '/' + (expected ?? '미확인') + '거래일'
    + ' · 매수 차단 ' + blockedDays.length + '일 · 수익률 차이 ' + differenceText
    + (mode === 'retrospective' ? ' · 과거 복원 자료 기준' : '')
    + (missing.length ? ' · 누락일 ' + missing.join(', ') + ' · 성과 수치 미검증' : '')
    + (!complete && !missing.length ? ' · 전체 커버리지를 확인할 수 없어 성과 수치 미검증' : '');
  if (orderPlan) {
    const offSubmitted = Number.isFinite(result.off?.submitted) ? result.off.submitted : '미확인';
    const onSubmitted = Number.isFinite(result.on?.submitted) ? result.on.submitted : '미확인';
    find('#a1-comparison-coverage').textContent += ' · 매수 선주문 기본 ' + offSubmitted + '건 / 적용 ' + onSubmitted + '건.';
    if (noAnchor.length) find('#a1-comparison-coverage').textContent += ' · 전일 마감 기준가 없음 (' + noAnchor.join(', ') + ').';
    const records = Array.isArray(result.records) ? result.records : [];
    find('#l4-result-plan-rows').replaceChildren(...records.map(row => {
      const li = document.createElement('li');
      const adjustment = row.adjustment ?? {};
      const weights = Array.isArray(adjustment.weights) ? adjustment.weights : [];
      const targets = Array.isArray(adjustment.targets) ? adjustment.targets : [];
      const pctText = value => Number.isFinite(value) ? pct(value) : '—';
      li.textContent = [row.target_date ?? '날짜 미상', decisionModeLabel(row),
        row.version ?? 'L4 버전 미확인',
        row.opinion?.action ? agentActionLabel(row.opinion.action, row.version) : '판단 미기록',
        '첫 진입 ' + pctText(adjustment.entryDip), '추가 간격 ' + pctText(adjustment.spacing),
        ...(weights.length ? ['매수 비중 ' + weights.map(value => value + '%').join(' / ')] : []),
        ...(targets.length ? ['익절 ' + targets.map(pctText).join(' / ')] : []),
        row.opinion?.rationale ?? '저장된 근거가 없습니다.'].join(' · ');
      return li;
    }));
  }
  const rows = orderPlan
    ? [...(result.pure ? [['A · 원본 PointA', result.pure]] : []),
      ...(result.off ? [['A · 지정가 OFF', result.off]] : []),
      ...(result.a1 ? [['A1-v2 · A 지정가 하방 회피', result.a1]] : []),
      ...(result.on ? [['L4-v3 · Agentic 지정가 조정', result.on]] : [])]
    : [...(result.off ? [['A · 지정가 OFF', result.off]] : []),
      ...(result.on ? [['A1-v2 · A 지정가 하방 회피', result.on]] : [])];
  const displayMetric = value => complete && Number.isFinite(value) ? percentage(value) : '—';
  const displayRatio = value => complete && Number.isFinite(value) ? ratio(value) : '—';
  find('#a1-comparison-rows').replaceChildren(...rows.map(([label, values]) => {
    const tr = document.createElement('tr');
    const cells = [label, displayMetric(values?.net), displayMetric(values?.drawdown),
      complete && Number.isFinite(values?.count) ? values.count : '—',
      displayMetric(values?.win), displayMetric(values?.averageWin),
      displayMetric(values?.averageLoss), displayRatio(values?.payoffRatio)];
    for (const value of cells) tr.insertCell().textContent = value ?? '—';
    return tr;
  }));
}
