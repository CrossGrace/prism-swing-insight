import {COMPANIES} from './market-intelligence-config.mjs';
import {continuousSessionBounds} from './runtime/market.mjs';
import {AGENT_VERSION, agentActionLabel} from './runtime/agentic-decisions.mjs';
import {kstDate} from './runtime/macro-context.mjs';
import {POINT_A} from './runtime/point-a.mjs';
import {isLadderMode} from './capital-ladder.mjs';
import {PLAN_VERSION, LEGACY_PLAN_VERSIONS, adjustedLadder} from './runtime/order-plans.mjs';

const find = selector => document.querySelector(selector);
const modes = {observed: '장전 실측', retrospective: '과거 복원'};
const kst = new Intl.DateTimeFormat('ko-KR', {dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Seoul'});
const cleanNarrative = value => typeof value === 'string' ? value.replace(/\s*\[[^\]]*\]/g, '').trim() : value;
const shortNarrative = value => {
  const clean = cleanNarrative(value);
  return typeof clean === 'string' && clean.length > 220 ? clean.slice(0, 219).trimEnd() + '…' : clean;
};
let mounted = false;
let availablePolicies = [];

function showDecision(row) {
  find('#a1-detail').hidden = !row;
  find('#aw-a1-state').textContent = row ? agentActionLabel(row.opinion.action, row.version) : '미확인';
  if (!row) return;
  const opinion = row.opinion;
  const items = [['판단', agentActionLabel(opinion.action, row.version)], ['구분', modes[row.mode]],
    ['시장', opinion.market], ['업종', opinion.sector], ['기업', opinion.company], ['판단 사유', opinion.rationale],
    ['정보 기준', kst.format(new Date(row.as_of))], ['판단 완료', kst.format(new Date(row.completed_at))]];
  find('#a1-opinion').replaceChildren(...items.map(([label, value]) => {
    const group = document.createElement('div');
    if (['시장', '업종', '기업', '판단 사유'].includes(label)) group.className = 'agent-narrative';
    const term = document.createElement('dt');
    const detail = document.createElement('dd');
    term.textContent = label;
    detail.textContent = ['시장', '업종', '기업', '판단 사유'].includes(label) ? cleanNarrative(value) : value;
    group.append(term, detail);
    return group;
  }));
  find('#a1-evidence').replaceChildren(...row.evidence.filter(item => opinion.evidence_ids.includes(item.id)).map(item => {
    const li = document.createElement('li');
    li.textContent = (item.label ?? item.kind) + ' · ' +
      (item.text ?? [item.value, item.unit].filter(value => value != null).join(' ')) +
      ' · ' + kst.format(new Date(item.availableAt)) + (item.reconstructed ? ' · 복원' : '');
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

export function mountAgenticDecision(getResponse, policies) {
  const planForm = find('#l4-plan');
  const selection = planForm.elements.policy;
  const selected = selection.value;
  availablePolicies = [{...POINT_A.policy, name: 'PointA'},
    ...policies.filter(policy => isLadderMode(policy.entryMode) && policy.id !== POINT_A.policy.id)];
  selection.replaceChildren(...availablePolicies.map(policy => new Option(policy.name, policy.id)));
  if (availablePolicies.some(policy => policy.id === selected)) selection.value = selected;
  if (mounted) return;
  mounted = true;
  const ticker = find('#a1-ticker');
  const status = find('#a1-status');
  const request = (params, options) => getResponse('agent-decisions?' + new URLSearchParams(params), options)
    .then(async response => {
      const body = await response.json();
      if (!response.ok) throw new Error(body.message ?? 'A1-v2 판단 기록을 불러오지 못했습니다.');
      return body;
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
  async function loadPlanRows(symbol, start, end, mode, detail = false) {
    const params = {ticker: symbol, start, end, mode};
    if (detail) params.detail = '1';
    const response = await getResponse('agent-order-plans?' + new URLSearchParams(params), {
      signal: AbortSignal.timeout(25_000),
    });
    const rows = await response.json();
    if (!response.ok) throw new Error(rows.message ?? 'PointA 주문 계획을 불러오지 못했습니다.');
    return rows;
  }
  async function ensureOrderPlanDays(symbol, days, policy, onProgress) {
    const pending = [...new Set(days)].sort();
    if (!pending.length) return;
    const failures = [];
    let cursor = 0;
    let completed = 0;
    const worker = async () => {
      while (cursor < pending.length) {
        const date = pending[cursor++];
        try {
          const response = await getResponse('agent-order-plans', {
            method: 'POST', headers: {'Content-Type': 'application/json'},
            signal: AbortSignal.timeout(100_000),
            body: JSON.stringify({ticker: symbol, date, mode: 'retrospective', policy}),
          });
          const row = await response.json();
          if (!response.ok) throw new Error(row.message ?? 'PointA 주문 계획을 생성하지 못했습니다.');
          if (row.target_date !== date || !row.opinion?.action) {
            throw new Error('생성 응답의 거래일 또는 판단을 확인하지 못했습니다.');
          }
        } catch (error) {
          failures.push(date + ': ' + (error instanceof Error ? error.message : '예상하지 못한 응답'));
        } finally {
          completed++;
          onProgress?.('PointA 주문 계획 생성 중 · ' + completed + '/' + pending.length + '일');
        }
      }
    };
    await Promise.all(Array.from({length: Math.min(3, pending.length)}, worker));
    let rows = [];
    let waitError = null;
    try {
      rows = await waitForDates(pending,
        () => loadPlanRows(symbol, pending[0], pending.at(-1), 'retrospective'),
        'PointA 주문 계획',
        (count, total) => onProgress?.('PointA 주문 계획 저장 확인 중 · ' + count + '/' + total + '일'));
    } catch (error) {
      waitError = error;
      try { rows = await loadPlanRows(symbol, pending[0], pending.at(-1), 'retrospective'); } catch {}
    }
    const savedDates = new Set(rows.map(row => row.target_date));
    const missing = pending.filter(date => !savedDates.has(date));
    if (missing.length) {
      const details = missing.map(date => failures.find(item => item.startsWith(date + ':'))
        ?? (date + ': ' + (waitError?.message ?? '응답 후에도 계획이 저장되지 않았습니다.')));
      throw new Error('PointA 일별 주문 계획 실패 — ' + details.join(' / '));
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
  const setTab = name => {
    for (const button of document.querySelectorAll('[data-aw-tab]')) button.setAttribute('aria-pressed', String(button.dataset.awTab === name));
    for (const pane of document.querySelectorAll('[data-aw-pane]')) pane.hidden = pane.dataset.awPane !== name;
  };
  for (const button of document.querySelectorAll('[data-aw-tab]')) button.addEventListener('click', () => setTab(button.dataset.awTab));
  function syncContext(day, kind) {
    planDate.value = day;
    planMode.value = kind;
    find('#aw-context').textContent = day + ' · ' + modes[kind];
    resetPlan();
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
    find('#aw-history-rows').replaceChildren(...rows.map(row => {
      const tr = document.createElement('tr');
      for (const value of [row.target_date, modes[row.mode], row.version, agentActionLabel(row.opinion.action, row.version)]) tr.insertCell().textContent = value;
      const button = document.createElement('button'); button.type = 'button'; button.textContent = '조회';
      button.addEventListener('click', () => {setTab('journal'); void openRecord(row.target_date, row.mode, row.version);});
      tr.insertCell().append(button); return tr;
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
    const opinion = row.opinion;
    const recommendation = row.recommendation;
    const keep = opinion.action === 'KEEP';
    find('#aw-plan-state').textContent = keep ? 'PointA 유지' : '조정 검토';
    find('#aw-pointa-review-title').textContent = keep ? 'PointA 정책 유지 권고' : 'PointA 정책 조정 권고';
    const lastSourceTime = Math.max(...row.evidence.filter(item => item.id.startsWith('today:'))
      .map(item => Date.parse(item.availableAt)).filter(Number.isFinite));
    find('#aw-pointa-review-freshness').textContent = row.review_date + ' · 검토 시각 ' + kst.format(new Date(row.as_of)) +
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
      ...POINT_A.policy.weights.map((value, index) => ['매수 ' + (index + 1) + '차 비중', value + '%', recommendation.weights[index] + '%', buyLabel]),
      ...POINT_A.policy.targets.map((value, index) => ['분할익절 ' + (index + 1) + '차', '+' + pct(value), '+' + pct(recommendation.targets[index]), sellLabel]),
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
        item.availableAt ? kst.format(new Date(item.availableAt)) : ''].filter(Boolean).join(' · ');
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
    journalSessions = sessions;
    journalRows = rows;
    const byDate = new Map(rows.filter(row => row.mode === 'retrospective').map(row => [row.target_date, row]));
    const start = startDate.value, end = endDate.value, today = kstDate(Date.now());
    const visibleSessions = sessions.filter(day => day >= start && day <= end);
    const entries = visibleSessions.map(day => ({date: day, record: byDate.get(day)}));
    if (journalReady && today >= start && today <= end) {
      if (!entries.some(entry => entry.date === today)) entries.push({date: today, record: byDate.get(today), isToday: true});
      if (ticker.value === POINT_A.dataset.ticker) entries.push({date: today, currentReview: reviewRow, isReview: true, isToday: true});
    }
    entries.sort((a, b) => a.date.localeCompare(b.date)
      || Number(Boolean(a.isReview)) - Number(Boolean(b.isReview)));
    const fullRange = start === '2026-11-01' && end === today;
    const reviewMissing = sessions.filter(day => day >= '2026-11-01' && day < today && !byDate.has(day));
    reviewButton.disabled = reviewing || !journalReady || Boolean(reviewError) || !sessions.length || ticker.value !== POINT_A.dataset.ticker || !fullRange || reviewMissing.length > 0 || Boolean(reviewRow);
    reviewButton.textContent = reviewRow ? '오늘 검토 기록 저장됨' : '오늘 PointA 조정 필요 여부 판단';
    if (reviewError) find('#aw-pointa-review-status').textContent = reviewError;
    else if (ticker.value !== POINT_A.dataset.ticker) find('#aw-pointa-review-status').textContent = 'PointA 기준 데이터는 OCI홀딩스에만 연결되어 있습니다.';
    else if (!fullRange) find('#aw-pointa-review-status').textContent = '오늘 검토는 11월 1일부터 오늘까지 전체 기록이 선택되어야 합니다.';
    else if (reviewMissing.length) find('#aw-pointa-review-status').textContent = '먼저 누락된 일별 시황 기록을 생성하세요.';
    else if (!reviewing) find('#aw-pointa-review-status').textContent = reviewRow ? '저장된 검토 결과입니다.'
      : sessions.length ? '일별 기록이 준비되었습니다. 오늘 정책 검토를 실행할 수 있습니다.' : '검토에 필요한 과거 시황 원장이 없습니다.';
    find('#aw-journal-rows').replaceChildren(...entries.map(entry => {
      const tr = document.createElement('tr');
      const row = entry.record;
      const opinion = entry.currentReview?.opinion ?? row?.opinion;
      const todayPending = entry.isReview && !entry.currentReview;
      const values = [entry.date,
        entry.isReview ? (entry.currentReview ? '오늘 PointA 검토 · 저장됨' : '오늘 PointA 검토 · 대기')
          : entry.isToday ? (row ? '오늘 장전 A1-v2 · 저장됨' : '오늘 장전 A1-v2 · 미생성')
          : row ? '분석 완료' : '기록 생성 전',
        shortNarrative(opinion?.market ?? (entry.isReview ? '검토 실행 후 표시' : '—')),
        shortNarrative(opinion?.sector ?? '—'), shortNarrative(opinion?.company ?? '—'),
        entry.isReview ? (todayPending ? '검토 대기' : entry.currentReview.opinion.action === 'KEEP' ? '유지 권고' : '조정 권고')
          : row ? agentActionLabel(row.opinion.action, row.version) : '대기'];
      for (const value of values) tr.insertCell().textContent = value;
      const button = document.createElement('button'); button.type = 'button';
      const isGenerating = generatingDates.has(ticker.value + ':' + entry.date);
      button.textContent = entry.isReview ? (entry.currentReview ? '결과' : '검토')
        : row ? '조회' : isGenerating ? '생성 중…' : '분석 생성';
      button.disabled = isGenerating || backfillActive || (entry.isReview && reviewButton.disabled);
      button.addEventListener('click', () => {
        if (entry.isReview) {
          setTab('policy');
          if (entry.currentReview) renderPolicyReview(entry.currentReview);
          else if (!reviewButton.disabled) reviewButton.click();
        }
        else if (row) void openRecord(entry.date, 'retrospective');
        else void generateDay(entry.date);
      });
      tr.insertCell().append(button); return tr;
    }));
    const missing = visibleSessions.filter(day => !byDate.has(day));
    const logged = visibleSessions.length - missing.length;
    find('#aw-a1-state').textContent = logged + '/' + visibleSessions.length + '일';
    coverage.hidden = !journalReady;
    coverage.textContent = '시황 원장 ' + visibleSessions.length + '거래일 · 분석 기록 ' + logged + '/' + visibleSessions.length +
      ' · 누락 ' + (missing.join(', ') || '없음') + (reviewRow ? ' · 오늘 PointA 검토 저장됨' : '');
    const backfill = find('#a1-backfill');
    backfill.disabled = backfillActive || !missing.length || !visibleSessions.length;
    backfill.textContent = backfillActive ? '일괄 분석 진행 중…' : missing.length ? '누락 일지 일괄 생성 · ' + missing.length + '일' : '일별 시황 기록 완료';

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
      const [market, rows, review] = await Promise.all([
        getResponse('market-intelligence?' + new URLSearchParams({ticker: symbol})).then(response => response.json()),
        request({ticker: symbol, start: startDate.value, end: endDate.value, mode: 'retrospective'}),
        symbol === POINT_A.dataset.ticker
          ? getResponse('agent-policy-reviews?' + new URLSearchParams({ticker: symbol, date: today}))
            .then(response => response.json()).then(rows => ({row: rows[0]})).catch(error => ({error: error.message}))
          : {},
      ]);
      if (version !== sequence) return;
      journalReady = true;
      reviewError = review.error ? '오늘 PointA 검토 조회 실패 · ' + review.error : '';
      const sessions = market.recentAvailability.filter(day => day.archive && day.date < today
        && day.date >= startDate.value && day.date <= endDate.value).map(day => day.date).sort();
      renderPolicyReview(review.row ?? null);
      renderJournal(sessions, rows);
      find('#aw-context').textContent = '시황 원장 보관일 기준 · 과거 분석은 각 날짜의 오전 9시 전 정보로 복원';
      if (!quiet) status.textContent = sessions.length ? '일별 시장 자료가 있는 거래일 ' + sessions.length + '일을 확인했습니다.'
        : '선택한 종목과 기간에 보관된 일별 시황 자료가 없습니다.';
    } catch (error) {
      if (version === sequence) status.textContent = error.message ?? '일별 시황 기록을 불러오지 못했습니다.';
    }
  };
  const openRecord = async (day, kind = 'retrospective', agentVersion = AGENT_VERSION) => {
    const detailVersion = ++detailSequence;
    showDecision(null);
    syncContext(day, kind);
    try {
      const [row] = await request({ticker: ticker.value, date: day, mode: kind, version: agentVersion});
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
  find('#a1-refresh').addEventListener('click', () => void loadJournal());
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
    const pending = journalSessions.filter(day => !journalRows.some(row => row.target_date === day));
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
  find('#aw-date').addEventListener('change', resetPlan);
  const planInput = () => ({ticker: ticker.value, date: planDate.value, mode: planMode.value,
    policy: availablePolicies.find(policy => policy.id === selection.value)});
  const planRequests = new Map();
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
          const rows = await loadPlanRows(input.ticker, input.date, input.date, input.mode, true);
          const row = rows.find(item => item.target_date === input.date);
          if (!row) throw new Error(input.date + ' PointA 주문 계획이 저장되지 않았습니다.');
          return {...row, adjustment: adjustedLadder(input.policy, row.opinion)};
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
  function resetPlan() {
    planStatus.textContent = '';
    planDetail.hidden = true;
    find('#aw-diff').hidden = true;
    find('#aw-order-plan-state').textContent = '미생성';
  }
  planDate.max = endDate.value;
  planForm.addEventListener('change', resetPlan);
  planForm.addEventListener('submit', async event => {
    event.preventDefault();
    const input = planInput();
    const button = planForm.querySelector('button');
    button.disabled = true;
    planDetail.hidden = true;
    planStatus.textContent = '장전 주문 계획을 생성하는 중입니다.';
    try {
      const row = await plan(input);
      if (JSON.stringify(input) !== JSON.stringify(planInput())) return;
      const {entryDip, spacing, weights, targets} = row.adjustment;
      planStatus.textContent = input.date + ' · ' + modes[input.mode] + ' · ' + agentActionLabel(row.opinion.action, AGENT_VERSION);
      const entries = [['첫 주문 하락폭', pct(entryDip)], ['추가 주문 간격', pct(spacing)],
        ['7단계 매수 비중', weights.map(value => value + '%').join(' / ')],
        ['익절 목표', targets.map(pct).join(' / ')], ['판단 근거', row.opinion.rationale]];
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
      find('#aw-order-plan-state').textContent = agentActionLabel(row.opinion.action, AGENT_VERSION);
      const diff = find('#aw-diff');
      diff.replaceChildren();
      const heading = document.createElement('h3'); heading.textContent = '기준 정책 / 조정 후'; diff.append(heading);
      const table = document.createElement('table');
      for (const values of [['항목','Base','Agentic'],['첫 진입폭',pct(input.policy.entryDip),pct(entryDip)],['추가 간격',pct(input.policy.addStepPct),pct(spacing)],
        ...input.policy.weights.map((value,index)=>['매수 '+(index+1)+'차 비중',value+'%',weights[index]+'%']),
        ...targets.map((target,index)=>['익절 '+(index+1),pct(input.policy.targets[index]),pct(target)])]) {
        const tr = table.insertRow(); for (const value of values) tr.insertCell().textContent = value;
      }
      diff.append(table); diff.hidden = false;
    } catch (error) {
      if (JSON.stringify(input) === JSON.stringify(planInput())) planStatus.textContent = error.message;
    } finally {
      button.disabled = false;
    }
  });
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
}

function renderBlindSimulation(id, run) {
  const result = run.result;
  const comparison = result.orderPlanComparison;
  const percent = value => value == null || !Number.isFinite(value) ? '—' : Number(value).toFixed(2) + '%';
  const ratio = value => value == null || !Number.isFinite(value) ? '—' : Number(value).toFixed(2);
  find('#aw-sim-result').hidden = false;
  find('#aw-sim-detail-link').href = '#results/' + encodeURIComponent(id);
  find('#aw-sim-result-meta').textContent = run.summary.ticker + ' · ' + run.summary.start + ' ~ ' + run.summary.end
    + ' · dataset ' + (result.datasetId ?? '미상');
  find('#aw-sim-result-coverage').textContent = '계획 커버리지 ' + comparison.covered + '/' + comparison.expected
    + '일 · 엄격 모드 ' + (comparison.strict ? '통과' : '아님') + ' · 누락 ' + (comparison.missing.join(', ') || '없음')
    + (comparison.noAnchor.length ? ' · 전일 기준가 누락 ' + comparison.noAnchor.join(', ') : '')
    + ' · 최종 계획 매수 차단 ' + comparison.blockedDays.length + '일';
  const metrics = [['청산 기준 수익률', percent(result.metrics.liquidatedNet)], ['완료 거래', result.trades.length],
    ['최대 낙폭', percent(result.metrics.drawdown)], ['미청산 포지션', result.metrics.openPosition ? '있음' : '없음']];
  find('#aw-sim-result-metrics').replaceChildren(...metrics.map(([label, value]) => {
    const box = document.createElement('div'), term = document.createElement('dt'), detail = document.createElement('dd');
    term.textContent = label; detail.textContent = value; box.append(term, detail); return box;
  }));
  const candidates = [['고정 PointA 지정가', comparison.off], ['PointA + A1-v2 하방 회피필터', comparison.a1],
    ['PointA + Agentic 매수·매도 조정', comparison.on]];
  if (comparison.pure) candidates.unshift(['PointA 원본 정책', comparison.pure]);
  find('#aw-sim-comparison-rows').replaceChildren(...candidates.map(([label, values]) => {
    const tr = document.createElement('tr');
    for (const value of [label, percent(values.net), percent(values.drawdown), values.count,
      percent(values.win), percent(values.averageWin), percent(values.averageLoss), ratio(values.payoffRatio)]) {
      tr.insertCell().textContent = value;
    }
    return tr;
  }));
  find('#aw-sim-plan-rows').replaceChildren(...comparison.records.map(row => {
    const tr = document.createElement('tr');
    for (const value of [row.target_date, agentActionLabel(row.opinion.a1Action ?? row.opinion.action, AGENT_VERSION), agentActionLabel(row.opinion.action, AGENT_VERSION),
      '−' + percent(row.adjustment.entryDip), percent(row.adjustment.spacing),
      row.adjustment.weights.map(weight => weight + '%').join(' / '),
      row.adjustment.targets.map(target => '+' + percent(target)).join(' / '), shortNarrative(row.opinion.rationale)]) {
      tr.insertCell().textContent = value ?? '—';
    }
    return tr;
  }));
  const events = result.events.filter(event => event.side === 'buy' || event.side === 'sell');
  find('#aw-sim-trade-rows').replaceChildren(...events.map(event => {
    const tr = document.createElement('tr');
    for (const value of [event.date, event.time, event.side === 'buy' ? '매수' : '매도', event.reason,
      Number(event.price).toLocaleString('ko-KR') + '원', Number(event.shares).toLocaleString('ko-KR'),
      event.side === 'sell' ? Number(event.realizedPnl).toLocaleString('ko-KR') + '원' : '—', event.decisionId ?? event.priceDecisionId ?? 'PointA 체결 규칙']) {
      tr.insertCell().textContent = value ?? '—';
    }
    return tr;
  }));
}

const pct = value => Number(value.toFixed(3)) + '%';

export function renderAgentComparison(result, percentage, ratio) {
  find('#a1-comparison').hidden = !result;
  const orderPlan = [PLAN_VERSION, ...LEGACY_PLAN_VERSIONS].includes(result?.version);
  find('#l4-result-plans').hidden = !orderPlan;
  if (!result) return;
  find('#a1-comparison-title').textContent = 'Agentic Simulation · ' + (orderPlan ? 'L4 장전 지정가' : 'A1-v2');
  const {mode, covered, expected, missing, blockedDays, difference, off, on} = result;
  find('#a1-comparison-coverage').textContent = modes[mode] + (orderPlan ? ' 주문 계획 ' : ' 판단 ') + covered + '/' + expected + '거래일 · ' + (orderPlan ? '신규·추가 매수 회피 ' : '실제 매수 차단 ') +
    blockedDays.length + '일 · 수익률 차이 ' + (difference > 0 ? '+' : '') + difference.toFixed(2) + '%p · Luna API 비용 별도.' +
    (mode === 'retrospective' ? ' 당시 이용 가능 시각을 적용한 사후 복원 실험입니다.' : '') +
    (missing.length ? ' 혼합 연구: 기록 누락일은 기본 조건 적용 (' + missing.join(', ') + ').' : '');
  if (orderPlan) {
    find('#a1-comparison-coverage').textContent += ' 매수 선주문 기본 ' + off.submitted + '건 / 적용 ' + on.submitted + '건.';
    if (result.noAnchor.length) {
      find('#a1-comparison-coverage').textContent += ' 전일 마감 기준가 없음 (' + result.noAnchor.join(', ') + ').';
    }
    find('#l4-result-plan-rows').replaceChildren(...result.records.map(row => {
      const li = document.createElement('li');
      const {entryDip, spacing, weights, targets} = row.adjustment;
      const shownWeights = weights ?? result.policy?.weights ?? [];
      li.textContent = [row.target_date, agentActionLabel(row.opinion.action, AGENT_VERSION), '첫 진입 −' + pct(entryDip),
        '추가 간격 ' + pct(spacing), ...(shownWeights.length ? ['매수 비중 ' + shownWeights.map(value => value + '%').join(' / ')] : []),
        '익절 ' + targets.map(pct).join(' / '), row.opinion.rationale].join(' · ');
      return li;
    }));
  }
  const rows = orderPlan ? [...(result.pure ? [['순수 Policy', result.pure]] : []), ['기본 지정가', off], ...(result.a1 ? [['A1-v2 + 지정가', result.a1]] : []), ['Agentic 지정가', on]] : [['OFF', off], ['ON', on]];
  find('#a1-comparison-rows').replaceChildren(...rows.map(([label, values]) => {
    const tr = document.createElement('tr');
    for (const value of [label, percentage(values.net), percentage(values.drawdown), values.count,
      percentage(values.win), percentage(values.averageWin), percentage(values.averageLoss), ratio(values.payoffRatio)]) {
      const cell = tr.insertCell();
      cell.textContent = value;
    }
    return tr;
  }));
}
