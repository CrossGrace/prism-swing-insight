import {COMPANIES} from './market-intelligence-config.mjs';
import {AGENT_ACTIONS} from './runtime/agentic-decisions.mjs';
import {kstDate} from './runtime/macro-context.mjs';
import {POINT_A} from './runtime/point-a.mjs';

const find = selector => document.querySelector(selector);
const modes = {observed: '장전 실측', retrospective: '과거 복원'};
const kst = new Intl.DateTimeFormat('ko-KR', {dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Seoul'});
let mounted = false;

function showDecision(row) {
  find('#a1-detail').hidden = !row;
  if (!row) return;
  const opinion = row.opinion;
  const items = [['판단', AGENT_ACTIONS[opinion.action]], ['구분', modes[row.mode]],
    ['시장', opinion.market], ['업종', opinion.sector], ['기업', opinion.company], ['판단 사유', opinion.rationale],
    ['정보 기준', kst.format(new Date(row.as_of))], ['판단 완료', kst.format(new Date(row.completed_at))]];
  find('#a1-opinion').replaceChildren(...items.map(([label, value]) => {
    const group = document.createElement('div');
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

export function mountAgenticDecision(getResponse) {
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
      status.textContent = rows.length ? rows.length + '개 판단 기록' : '저장된 A1 판단이 없습니다.';
      history.value = selection || history.options[1]?.value || '';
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
    date.value = day;
    mode.value = kind;
    try {
      const [row] = await request({ticker: ticker.value, date: day, mode: kind});
      if (version === sequence) showDecision(row);
    } catch (error) {
      if (version === sequence) status.textContent = error.message;
    }
  };
  ticker.replaceChildren(...Object.entries(COMPANIES).map(([code, company]) => new Option(company.name, code)));
  date.max = date.value = kstDate(Date.now());
  ticker.addEventListener('change', () => load());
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
  const simulate = find('#a1-simulate');
  simulate.addEventListener('submit', async event => {
    event.preventDefault();
    const button = simulate.querySelector('button');
    const runStatus = find('#a1-run-status');
    const {start, end, mode} = Object.fromEntries(new FormData(simulate));
    button.disabled = true;
    runStatus.textContent = 'OCI 분봉에서 PointA의 A1 적용 전후를 비교하는 중입니다.';
    try {
      const ticker = POINT_A.dataset.ticker;
      const pinned = start >= POINT_A.period[0] && end <= POINT_A.period[1];
      const datasetId = pinned ? POINT_A.dataset.id : (await getResponse('minute-dataset?' +
        new URLSearchParams({ticker}))).headers.get('X-Dataset-Id');
      if (!datasetId) throw new Error('OCI 분봉 데이터를 확인할 수 없습니다.');
      const response = await getResponse('simulation-runs', {
        method: 'POST', headers: {'Content-Type': 'application/json'},
        signal: AbortSignal.timeout(55_000),
        body: JSON.stringify({id: crypto.randomUUID(), ticker, datasetId, start, end, scope: 'all',
          policy: {...POINT_A.policy, name: 'PointA · Agentic A1', agentMode: mode}, initialCapital: POINT_A.initialCapital}),
      });
      const {id} = await response.json();
      runStatus.textContent = '비교 결과를 저장했습니다.';
      window.dispatchEvent(new Event('simulation-history-updated'));
      location.hash = 'results/' + id;
    } catch (error) {
      runStatus.textContent = error.message;
    } finally {
      button.disabled = false;
    }
  });
  void load();
}

export function renderAgentComparison(result, percentage, ratio) {
  find('#a1-comparison').hidden = !result;
  if (!result) return;
  const {mode, covered, expected, missing, blockedDays, difference, off, on} = result;
  find('#a1-comparison-coverage').textContent = modes[mode] + ' 판단 ' + covered + '/' + expected + '거래일 · 실제 매수 차단 ' +
    blockedDays.length + '일 · 수익률 차이 ' + (difference > 0 ? '+' : '') + difference.toFixed(2) + '%p · Luna API 비용 별도.' +
    (mode === 'retrospective' ? ' 당시 이용 가능 시각을 적용한 사후 복원 실험입니다.' : '') +
    (missing.length ? ' 판단 누락일은 기본 정책 적용 (' + missing.join(', ') + ').' : '');
  find('#a1-comparison-rows').replaceChildren(...[['OFF', off], ['ON', on]].map(([label, values]) => {
    const tr = document.createElement('tr');
    for (const value of [label, percentage(values.net), percentage(values.drawdown), values.count,
      percentage(values.win), percentage(values.averageWin), percentage(values.averageLoss), ratio(values.payoffRatio)]) {
      const cell = tr.insertCell();
      cell.textContent = value;
    }
    return tr;
  }));
}
