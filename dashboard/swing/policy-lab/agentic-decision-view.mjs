import {COMPANIES} from './market-intelligence-config.mjs';
import {AGENT_ACTIONS} from './runtime/agentic-decisions.mjs';
import {kstDate} from './runtime/macro-context.mjs';
import {POINT_A} from './runtime/point-a.mjs';
import {isLadderMode} from './capital-ladder.mjs';
import {PLAN_VERSION, LEGACY_PLAN_VERSION, STATEFUL_PLAN_VERSION} from './runtime/order-plans.mjs';

const find = selector => document.querySelector(selector);
const modes = {observed: '장전 실측', retrospective: '과거 복원'};
const kst = new Intl.DateTimeFormat('ko-KR', {dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Seoul'});
let mounted = false;
let availablePolicies = [];

function showDecision(row) {
  find('#a1-detail').hidden = !row;
  find('#aw-a1-state').textContent = row ? AGENT_ACTIONS[row.opinion.action] : '미확인';
  if (!row) return;
  const opinion = row.opinion;
  const items = [['판단', AGENT_ACTIONS[opinion.action]], ['구분', modes[row.mode]],
    ['시장', opinion.market], ['업종', opinion.sector], ['기업', opinion.company], ['판단 사유', opinion.rationale],
    ['정보 기준', kst.format(new Date(row.as_of))], ['판단 완료', kst.format(new Date(row.completed_at))]];
  find('#a1-opinion').replaceChildren(...items.map(([label, value]) => {
    const group = document.createElement('div');
    if (['시장', '업종', '기업', '판단 사유'].includes(label)) group.className = 'agent-narrative';
    const term = document.createElement('dt');
    const detail = document.createElement('dd');
    term.textContent = label;
    detail.textContent = value;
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
  const history = find('#a1-history');
  const status = find('#a1-status');
  const form = find('#a1-generate');
  const date = form.elements.date;
  const mode = form.elements.mode;
  const request = (params, options) => getResponse('agent-decisions?' + new URLSearchParams(params), options)
    .then(response => response.json());
  let sequence = 0;
  const sharedDate = find('#aw-date'), sharedMode = find('#aw-mode');
  const setTab = name => {
    for (const button of document.querySelectorAll('[data-aw-tab]')) button.setAttribute('aria-pressed', String(button.dataset.awTab === name));
    for (const pane of document.querySelectorAll('[data-aw-pane]')) pane.hidden = pane.dataset.awPane !== name;
  };
  for (const button of document.querySelectorAll('[data-aw-tab]')) button.addEventListener('click', () => setTab(button.dataset.awTab));
  function syncContext(day, kind) {
    sharedDate.value = date.value = planForm.elements.date.value = day;
    sharedMode.value = mode.value = planForm.elements.mode.value = kind;
    find('#aw-context').textContent = day + ' · ' + modes[kind];
    resetPlan();
  }
  function renderHistory(rows) {
    find('#aw-history-rows').replaceChildren(...rows.map(row => {
      const tr = document.createElement('tr');
      for (const value of [row.target_date, modes[row.mode], AGENT_ACTIONS[row.opinion.action]]) tr.insertCell().textContent = value;
      const button = document.createElement('button'); button.type = 'button'; button.textContent = '조회';
      button.addEventListener('click', () => {history.value = row.target_date + ':' + row.mode; setTab('overview'); void openRecord();});
      tr.insertCell().append(button); return tr;
    }));
  }
  const load = async (selection = '') => {
    const version = ++sequence;
    showDecision(null);
    status.textContent = '장전 판단 기록을 불러오는 중입니다.';
    history.replaceChildren(new Option('생성할 날짜 직접 선택', ''));
    try {
      const rows = await request({ticker: ticker.value});
      if (version !== sequence) return;
      history.append(...rows.map(row => new Option(row.target_date + ' · ' + modes[row.mode] + ' · ' +
        AGENT_ACTIONS[row.opinion.action], row.target_date + ':' + row.mode)));
      renderHistory(rows);
      status.textContent = rows.length ? rows.length + '개 판단 기록' : '저장된 A1 판단이 없습니다.';
      history.value = selection || history.options[1]?.value || '';
      if (selection && !history.value) {showDecision(null); status.textContent += ' · 선택 날짜의 판단 없음';}
      if (history.value) await openRecord();
    } catch (error) {
      if (version === sequence) status.textContent = error.message;
    }
  };
  const openRecord = async () => {
    const version = ++sequence;
    showDecision(null);
    if (!history.value) return;
    const [day, kind] = history.value.split(':');
    syncContext(day, kind);
    try {
      const [row] = await request({ticker: ticker.value, date: day, mode: kind});
      if (version === sequence) showDecision(row);
    } catch (error) {
      if (version === sequence) status.textContent = error.message;
    }
  };
  ticker.replaceChildren(...Object.entries(COMPANIES).map(([code, company]) => new Option(company.name, code)));
  date.max = sharedDate.max = kstDate(Date.now());
  for (const control of [sharedDate, sharedMode]) control.addEventListener('change', () => {
    syncContext(sharedDate.value, sharedMode.value);
    history.value = sharedDate.value + ':' + sharedMode.value;
    if (history.value) void openRecord(); else {++sequence; showDecision(null); status.textContent = '선택 날짜의 판단 없음';}
  });
  ticker.addEventListener('change', () => { resetPlan(); void load(); });
  find('#a1-refresh').addEventListener('click', () => load(history.value));
  history.addEventListener('change', openRecord);
  form.addEventListener('submit', async event => {
    event.preventDefault();
    const button = form.querySelector('button');
    const params = {ticker: ticker.value, date: date.value, mode: mode.value};
    ticker.disabled = button.disabled = true;
    status.textContent = 'Luna Max 장전 판단을 생성하는 중입니다.';
    try {
      await request(params, {method: 'POST', signal: AbortSignal.timeout(100_000)});
      await load(params.date + ':' + params.mode);
    } catch (error) {
      status.textContent = error.message;
    } finally {
      ticker.disabled = button.disabled = false;
    }
  });
  const planDate = planForm.elements.date;
  const planMode = planForm.elements.mode;
  const planStatus = find('#l4-plan-status');
  const planDetail = find('#l4-plan-detail');
  const planInput = () => ({ticker: ticker.value, date: planDate.value, mode: planMode.value,
    policy: availablePolicies.find(policy => policy.id === selection.value)});
  const planRequests = new Map();
  const plan = input => {
    const body = JSON.stringify(input);
    if (!planRequests.has(body)) {
      const request = getResponse('agent-order-plans', {
        method: 'POST', headers: {'Content-Type': 'application/json'}, signal: AbortSignal.timeout(55_000), body,
      }).then(response => response.json()).finally(() => planRequests.delete(body));
      planRequests.set(body, request);
    }
    return planRequests.get(body);
  };
  function resetPlan() {
    planStatus.textContent = '';
    planDetail.hidden = true;
    find('#aw-diff').hidden = true;
    find('#aw-plan-state').textContent = '미생성';
    find('#aw-policy-state').textContent = selection.selectedOptions[0]?.textContent ?? '미선택';
  }
  planDate.max = planDate.value = date.value;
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
      const {entryDip, spacing, targets} = row.adjustment;
      planStatus.textContent = input.date + ' · ' + modes[input.mode] + ' · ' + AGENT_ACTIONS[row.opinion.action];
      const entries = [['첫 주문 하락폭', pct(entryDip)], ['추가 주문 간격', pct(spacing)],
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
      find('#aw-plan-state').textContent = AGENT_ACTIONS[row.opinion.action];
      const diff = find('#aw-diff');
      diff.replaceChildren();
      const heading = document.createElement('h3'); heading.textContent = '기준 정책 / 조정 후'; diff.append(heading);
      const table = document.createElement('table');
      for (const values of [['항목','Base','Agentic'],['첫 진입폭',pct(input.policy.entryDip),pct(entryDip)],['추가 간격',pct(input.policy.addStepPct),pct(spacing)],...targets.map((target,index)=>['익절 '+(index+1),pct(input.policy.targets[index]),pct(target)])]) {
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
    const {start, end, capital, runMode} = Object.fromEntries(new FormData(simulate));
    const {ticker: symbol, mode, policy} = planInput();
    button.disabled = true;
    runStatus.textContent = '저장된 분봉의 거래일을 확인하는 중입니다.';
    try {
      if (start > end) throw new Error('시작일과 종료일을 확인하세요.');
      const pinned = symbol === POINT_A.dataset.ticker && start >= POINT_A.period[0] && end <= POINT_A.period[1];
      const dataResponse = await getResponse('minute-dataset?' + new URLSearchParams({ticker: symbol,
        ...(pinned ? {id: POINT_A.dataset.id} : {})}));
      const datasetId = dataResponse.headers.get('X-Dataset-Id');
      if (!datasetId) throw new Error('선택한 종목의 분봉 데이터를 확인할 수 없습니다.');
      const {sessions} = await dataResponse.json();
      const days = new Set(sessions.map(([day]) => day));
      if (!days.has(start) || !days.has(end)) {
        throw new Error('분봉이 저장된 거래일을 선택하세요. ' + sessions[0][0] + ' ~ ' + sessions.at(-1)[0][0]);
      }
      const requiredDays = [...days].filter(day => day >= start && day <= end).sort();
      const coverage = find('#aw-coverage'); coverage.hidden = false;
      const recorded = await request({ticker: symbol, mode});
      const available = new Set(recorded.map(row => row.target_date));
      const absent = requiredDays.filter(day => !available.has(day));
      coverage.textContent = 'A1 ' + (requiredDays.length - absent.length) + '/' + requiredDays.length + '일 · 누락 ' + (absent.join(', ') || '없음');
      if (runMode === 'stateful') {
        if (mode !== 'retrospective') throw new Error('상태 기반 연구는 과거 복원 모드에서 실행하세요.');
        const requestBody = {ticker: symbol, datasetId, start, end, policy, initialCapital: Number(capital)};
        const job = await getResponse('agentic-jobs', {method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(requestBody)}).then(r=>r.json());
        localStorage.setItem('prism-agentic-job', JSON.stringify(job));
        runStatus.textContent = '서버 작업 등록 · ' + job.id + ' · 아래 작업 조회 버튼으로 확인';
        return;
      }
      if (runMode !== 'hybrid' && absent.length) throw new Error('A1 판단 누락: ' + absent.join(', '));
      if (runMode === 'generate') {
        const rows = await request({ticker: symbol, mode});
        const dates = rows.map(row => row.target_date).filter(day => days.has(day) && day >= start && day <= end).sort();
        for (const [index, day] of dates.entries()) {
          runStatus.textContent = '장전 계획 ' + (index + 1) + '/' + dates.length + ' · ' + day;
          try {
            await plan({ticker: symbol, date: day, mode, policy});
          } catch (error) {
            throw new Error(day + ' 계획 생성 실패. ' + error.message);
          }
        }
      }
      runStatus.textContent = '분봉 체결을 재생하고 결과를 저장하는 중입니다.';
      const input = {ticker: symbol, datasetId, start, end, scope: 'all', policy,
        orderPlanMode: mode, strictOrderPlans: runMode !== 'hybrid', initialCapital: Number(capital)};
      const payload = JSON.stringify(input);
      if (pendingRun?.payload !== payload) pendingRun = {id: crypto.randomUUID(), payload};
      const response = await getResponse('simulation-runs', {
        method: 'POST', headers: {'Content-Type': 'application/json'},
        signal: AbortSignal.timeout(55_000),
        body: JSON.stringify({id: pendingRun.id, ...input}),
      });
      const {id} = await response.json();
      pendingRun = null;
      runStatus.textContent = '비교 결과를 저장했습니다.';
      window.dispatchEvent(new Event('simulation-history-updated'));
      location.hash = 'results/' + id;
    } catch (error) {
      runStatus.textContent = error.message;
    } finally {
      button.disabled = false;
    }
  });
  find('#aw-job-refresh').addEventListener('click', async () => {
    const status = find('#a1-run-status');
    try {
      const job = JSON.parse(localStorage.getItem('prism-agentic-job') ?? 'null');
      if (!job) throw new Error('저장된 서버 작업이 없습니다.');
      const result = await getResponse('agentic-jobs?' + new URLSearchParams({id:job.id, runId:job.runId})).then(r=>r.json());
      status.textContent = '서버 작업: ' + result.status;
      if (result.status === 'completed') {window.dispatchEvent(new Event('simulation-history-updated')); location.hash = 'results/' + job.runId;}
    } catch(error) {status.textContent = error.message;}
  });
  syncContext(date.max, mode.value);
  void load();
}

const pct = value => Number(value.toFixed(3)) + '%';

export function renderAgentComparison(result, percentage, ratio) {
  find('#a1-comparison').hidden = !result;
  const orderPlan = [PLAN_VERSION, LEGACY_PLAN_VERSION, STATEFUL_PLAN_VERSION].includes(result?.version);
  find('#l4-result-plans').hidden = !orderPlan;
  if (!result) return;
  find('#a1-comparison-title').textContent = 'Agentic Simulation · ' + (orderPlan ? 'L4 장전 지정가' : 'A1');
  const {mode, covered, expected, missing, blockedDays, difference, off, on} = result;
  find('#a1-comparison-coverage').textContent = modes[mode] + (orderPlan ? ' 주문 계획 ' : ' 판단 ') + covered + '/' + expected + '거래일 · ' + (orderPlan ? '신규·추가 주문 보류/회피 ' : '실제 매수 차단 ') +
    blockedDays.length + '일 · 수익률 차이 ' + (difference > 0 ? '+' : '') + difference.toFixed(2) + '%p · Luna API 비용 별도.' +
    (mode === 'retrospective' ? ' 당시 이용 가능 시각을 적용한 사후 복원 실험입니다.' : '') +
    (missing.length ? ' 혼합 연구: 기록 누락일은 기본 조건 적용 (' + missing.join(', ') + ').' : '');
  if (orderPlan) {
    if (result.cost?.status === 'ESTIMATED_FULL_REPLAY') find('#a1-comparison-coverage').textContent += ' 추정 전체 API 비용 '+Math.round(result.cost.costKrw).toLocaleString('ko-KR')+'원 · 비용 차감 '+result.cost.netAfterApi.toFixed(2)+'%.';
    else if (result.cost) find('#a1-comparison-coverage').textContent += ' API 사용량 '+result.cost.inputTokens+' / '+result.cost.outputTokens+' 토큰 · 비용 미확정.';
    if (result.orderAudit) find('#a1-comparison-coverage').textContent += ' 부분 체결 '+result.orderAudit.partialCancelled+'건.';
    find('#a1-comparison-coverage').textContent += ' 매수 선주문 기본 ' + off.submitted + '건 / 적용 ' + on.submitted + '건.';
    if (result.noAnchor.length) {
      find('#a1-comparison-coverage').textContent += ' 전일 마감 기준가 없음 (' + result.noAnchor.join(', ') + ').';
    }
    find('#l4-result-plan-rows').replaceChildren(...result.records.map(row => {
      const li = document.createElement('li');
      const {entryDip, spacing, targets, sizeFactor} = row.adjustment;
      const state = row.opinion.portfolioState;
      li.textContent = [row.target_date, AGENT_ACTIONS[row.opinion.action], '첫 진입 −' + pct(entryDip),
        '추가 간격 ' + pct(spacing), '익절 ' + targets.map(pct).join(' / '), ...(sizeFactor === undefined ? [] : ['수량 배율 '+sizeFactor.toFixed(2)]), ...(state ? ['장전 현금 '+Math.round(state.cash).toLocaleString('ko-KR')+'원','보유 '+state.shares+'주'] : []), row.opinion.rationale].join(' · ');
      return li;
    }));
  }
  const rows = orderPlan ? [...(result.pure ? [['순수 Policy', result.pure]] : []), ['기본 지정가', off], ...(result.a1 ? [['A1 + 지정가', result.a1]] : []), ['Agentic 지정가', on]] : [['OFF', off], ['ON', on]];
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
