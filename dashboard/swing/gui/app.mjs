import {renderMi} from './mi-view.mjs';
import {candles, groupBars, eventKey, selectionLoader} from './model.mjs';

const $ = selector => document.querySelector(selector);
const content = $('#content');
const missing = '미확인';
const fmt = value => Number.isFinite(value) ? value.toLocaleString('ko-KR', {maximumFractionDigits: 4}) : value || missing;
const clock = time => /^\d{6}$/.test(time) ? time.slice(0, 2) + ':' + time.slice(2, 4) : missing;
const side = row => row.side === 'sell' ? '매도' : row.side === 'buy' ? '매수' : '방향 미확인';
const kinds = {order: '주문', fill: '체결', exit: '청산', audit: '판단 기록'};
function add(parent, tag, text, className) {
  const el = document.createElement(tag);
  if (text != null) el.textContent = text;
  if (className) el.className = className;
  parent.append(el);
  return el;
}
function panel(title) {
  const el = add(content, 'section');
  add(el, 'h2', title);
  return el;
}
function button(parent, label, click) {
  const el = add(parent, 'button', label);
  el.onclick = click;
  return el;
}
function policyText(p) {
  return '진입 하락률(%) ' + fmt(p.entryDip) + ' · 추가 간격(%) ' + fmt(p.addStepPct ?? p.spacing)
    + '\n분할 비중(%) ' + (p.weights.join(' / ') || missing) + '\n익절 목표(%) ' + (p.targets.join(' / ') || missing);
}
function describe(record) {
  return [record.target_date, record.version?.split(':')[0], record.mode, record.action].map(fmt).join(' · ')
    + '\n판단 근거 ' + fmt(record.rationale) + '\n자료 기준 ' + fmt(record.as_of) + ' · 완료 ' + fmt(record.completed_at)
    + (record.adjustment ? '\n조정안 · ' + policyText(record.adjustment) : '');
}
function label(row) {
  if (row.kind === 'exit') return fmt(row.exitDate) + ' ' + clock(row.exit) + ' · 매도 청산 · 평균 ' + fmt(row.sell);
  const when = fmt(row.date) + ' ' + clock(row.time);
  if (row.kind === 'audit') return when + ' · ' + fmt(row.action);
  if (row.kind === 'order') return when + ' · ' + side(row) + ' 주문 · 지정가 ' + fmt(row.limit) + ' · ' + fmt(row.status);
  return when + ' · ' + side(row) + ' 체결 · ' + fmt(row.price) + ' × ' + fmt(row.shares) + '주';
}
function detail(row, decisions) {
  const info = [label(row), '기록 번호 ' + fmt(row.id) + ' · 전략 ' + fmt(row.strategy), '사유 ' + fmt(row.reason)];
  if (row.sideSource) info.push('매수 방향은 원본 분할매수 주문 형식 기준입니다.');
  if (row.kind === 'order') info.push('단계 ' + fmt(row.stage) + ' · 비중(%) ' + fmt(row.weight)
    + ' · 축소율(%) ' + fmt(row.reductionPct) + ' · 체결 시각 ' + clock(row.fillTime)
    + (!row.time ? '\n제출 시각 미확인 · 활성 시각 ' + clock(eventKey(row).slice(10)) : ''));
  if (row.kind === 'fill') info.push('거래 묶음 ' + fmt(row.campaignId) + ' · 체결 후 보유 수량 ' + fmt(row.sharesHeld));
  if (row.kind === 'exit') info.push('거래 전체 수량 ' + fmt(row.shares) + '주');
  info.push(...(row.links.length ? row.links.map(({role, decisionIndex}) =>
    'Agentic ' + role + ' · ' + (decisionIndex == null ? '원본 연결 미검증' : describe(decisions[decisionIndex]))) : ['Agentic 영향 미확인']));
  return info.join('\n');
}

let observer;
function chart(data) {
  const paper = data.view === 'paper-policy';
  const minutes = candles(data.series);
  const byKey = new Map(minutes.map(bar => [bar.key, bar]));
  const last = minutes.at(-1);
  const card = panel(paper ? '저장된 모의 재생' : '저장 시세 · 실시간 연결 없음');
  if (last) {
    add(card, 'strong', last.date + ' ' + clock(last.key.slice(10)) + ' KST · 마지막 종가 ' + fmt(last.close) + '원');
    add(card, 'p', '저장 구간 기준 · 누락 구간과 원본 완전성은 미검증입니다.');
  } else add(card, 'p', '사용할 수 있는 저장 가격이 없습니다.');
  const controls = add(card, 'div', null, 'controls');
  const graph = add(card, 'div');
  const readout = add(card, 'p');
  let frame = 'date', anchor = last, bars = [], start = 0, width = 0, step = 0;
  let selected, ledger, explanation;
  const buttons = new Map();
  const groups = {order: data.orders, fill: data.fills, exit: data.exits, audit: data.audit};
  const rows = Object.values(groups).flatMap(list => list ?? []);
  function select(row) {
    selected = row;
    const point = byKey.get(eventKey(row));
    explanation.textContent = detail(row, data.decisions) + (point ? '' : '\n해당 분봉 연결 미확인');
    if (point) anchor = point;
    draw();
  }
  function draw() {
    if (!last) return;
    graph.replaceChildren();
    width = Math.max(240, graph.clientWidth);
    const size = Math.max(5, Math.floor((width - 76) / 13));
    bars = groupBars(minutes, frame);
    const center = bars.findIndex(b => b[frame] === anchor[frame]);
    start = Math.max(0, Math.min(bars.length - size, center - Math.floor(size / 2)));
    const visible = bars.slice(start, start + size);
    step = (width - 76) / visible.length;
    const x = i => 8 + (i + .5) * step;
    const high = Math.max(...visible.map(b => b.high)), low = Math.min(...visible.map(b => b.low));
    const y = n => 42 + (high === low ? 77 : 154 * (high - n) / (high - low));
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('height', '292');
    svg.setAttribute('aria-label', '저장 가격과 모의 기록 · 봉을 누르면 상세를 표시합니다.');
    graph.append(svg);
    function shape(type, attrs, text) {
      const el = document.createElementNS(svg.namespaceURI, type);
      for (const [key, value] of Object.entries(attrs)) el.setAttribute(key, value);
      if (text != null) el.textContent = text;
      svg.append(el);
      return el;
    }
    for (const n of new Set([high, (high + low) / 2, low])) {
      shape('line', {x1: 0, x2: width - 70, y1: y(n), y2: y(n), stroke: '#e4ebe6'});
      shape('text', {x: width - 66, y: y(n) + 4}, fmt(n));
    }
    const focus = bars[center];
    readout.textContent = (frame === 'week' ? focus.week + ' 주' : focus.date + (frame === 'key' ? ' ' + clock(focus.key.slice(10)) : ''))
      + ' · 시 ' + fmt(focus.open) + ' 고 ' + fmt(focus.high) + ' 저 ' + fmt(focus.low) + ' 종 ' + fmt(focus.close);
    const indices = new Map(visible.map((bar, index) => [bar[frame], index]));
    const markers = new Map();
    for (const row of rows) {
      const bar = byKey.get(eventKey(row));
      if (!bar || row.kind === 'audit') continue;
      const i = indices.get(bar[frame]);
      if (i == null) continue;
      const lane = row.kind === 'order' ? 0 : row.kind === 'exit' ? 3 : row.side === 'sell' ? 2 : row.side === 'buy' ? 1 : 4;
      const key = i + '/' + lane;
      if (!markers.has(key)) markers.set(key, {i, lane, items: []});
      markers.get(key).items.push(row);
    }
    visible.forEach((bar, i) => {
      const color = bar.close >= bar.open ? '#bb4944' : '#3566a4';
      const w = Math.min(14, step * .65);
      if (bar === focus) shape('rect', {x: x(i) - step / 2, width: step, y: 30, height: 175, fill: '#eef4ef'});
      shape('line', {x1: x(i), x2: x(i), y1: y(bar.high), y2: y(bar.low), stroke: color});
      shape('rect', {x: x(i) - w / 2, y: y(Math.max(bar.open, bar.close)), width: w,
        height: Math.max(1, Math.abs(y(bar.close) - y(bar.open))), fill: color});
      shape('rect', {x: x(i) - step / 2, y: 28, width: step, height: 180, fill: 'transparent', 'data-index': i})
        .onclick = () => { anchor = bar; draw(); };
    });
    for (const {i, lane, items} of markers.values()) {
      const cy = [14, 214, 232, 250, 268][lane];
      const target = shape('g', {'data-index': i});
      const circle = shape('circle', {cx: x(i), cy, r: 7, fill: ['#836218','#a73330','#365e9c','#156849','#666'][lane],
        stroke: items.includes(selected) ? 'black' : 'none', 'stroke-width': 2});
      const mark = shape('text', {x: x(i), y: cy + 4, 'text-anchor': 'middle'},
        items.length > 1 ? '+' : ['주', '매', '도', '청', '?'][lane]);
      mark.style.fill = 'white';
      target.append(circle, mark);
      target.onclick = () => {
        const row = items[(items.indexOf(selected) + 1) % items.length];
        showRows(items);
        select(row);
      };
    }
    const tick = bar => frame === 'key' ? clock(bar.key.slice(10)) : bar[frame];
    shape('text', {x: 0, y: 288}, tick(visible[0]));
    shape('text', {x: width - 70, y: 288, 'text-anchor': 'end'}, tick(visible.at(-1)));
    for (const [name, btn] of buttons) btn.setAttribute('aria-pressed', String(frame === name));
    prev.disabled = start === 0;
    next.disabled = start + size >= bars.length;
  }
  function move(direction) {
    const offset = Math.max(0, Math.min(bars.length - 1, bars.findIndex(b => b[frame] === anchor[frame]) +
      direction * Math.max(1, Math.floor((width - 76) / 26))));
    anchor = bars[offset];
    draw();
  }
  const prev = button(controls, '← 이전', () => move(-1));
  for (const [key, name] of [['week','주봉'], ['date','일봉'], ['key','분봉']])
    buttons.set(key, button(controls, name, () => { frame = key; draw(); }));
  const next = button(controls, '다음 →', () => move(1));
  controls.hidden = !last;
  if (last) {
    observer = new ResizeObserver(draw);
    observer.observe(graph);
    draw();
  }
  function showRows(items) {
    ledger.replaceChildren();
    if (!items) return add(ledger, 'p', '상세 원장 미확인');
    if (!items.length) return add(ledger, 'p', '해당 기록이 없습니다.');
    let offset = 0;
    function page() {
      ledger.replaceChildren();
      for (const row of items.slice(offset, offset + 50)) button(ledger, label(row), () => select(row));
      if (offset > 0) button(ledger, '이전 기록', () => { offset = Math.max(0, offset - 50); page(); });
      if (offset + 50 < items.length) button(ledger, '다음 기록', () => { offset += 50; page(); });
      ledger.scrollTop = 0;
    }
    page();
  }
  if (paper) {
    add(card, 'p', '주 주문(시각 누락 시 활성 기준) · 매 매수 체결 · 도 매도 체결 · 청 청산 · ? 방향 미확인 · + 복수 기록');
    const log = panel('주문과 체결 내역');
    if (data.completedCount != null && (!data.fills || !data.exits))
      add(log, 'p', '요약 기준 완료 거래 ' + fmt(data.completedCount) + '건 · 일부 상세 원장 미확인');
    const filters = add(log, 'div', null, 'controls');
    explanation = add(log, 'p', '차트 표시나 아래 기록을 선택하십시오.', 'detail');
    ledger = add(log, 'div', null, 'ledger');
    for (const [kind, items] of Object.entries(groups)) {
      button(filters, kinds[kind] + ' ' + (items?.length ?? missing), () => {
        selected = null;
        explanation.textContent = kinds[kind] + ' 기록을 선택하십시오.';
        showRows(items);
        draw();
      });
    }
    showRows(data.fills ?? data.orders ?? data.exits);
    add(log, 'p', '검증된 Agentic ON 순손익은 확인할 수 없습니다. 원본과 일치하는 판단만 표시합니다.');
    if (data.coverage.expected != null)
      add(log, 'p', '원본 일치 판단 ' + data.decisions.length + '건 · 대상 ' + data.coverage.expected + '일');
    for (const record of data.decisions) add(log, 'p', describe(record));
  }
}

function sourceLines(root, item) {
  for (const source of item.sources ?? []) {
    const fields = [source.title, source.source, source.host, source.publishedAt ?? source.date].filter(Boolean);
    add(root, 'p', '출처 · ' + (fields.join(' · ') || missing));
  }
}

function phaseLabel(phase) {
  return phase === 'late' ? '장전 마감 이후' : phase === 'preopen' ? '장전' : fmt(phase);
}

function renderMarket({macro, report, dailyMacro, dailyReport, archive}) {
  if ((dailyMacro || dailyReport) && !macro && !report)
    add(content, 'p', '해당 보고일에 확인된 장전 관측 자료가 없습니다.');
  const labels = {overnight:'미국장과 밤사이 변화', events:'주요 일정', domestic:'국내시장 확인 변수'};
  for (const row of [macro, report, dailyMacro, dailyReport]) {
    if (!row) continue;
    const editorial = row === dailyMacro || row === dailyReport;
    const label = editorial ? 'DAILY · 편집 자료' : row.sourceClass === 'observed' ? '장전 실측 · 봉인 확인'
      : row.sourceClass === 'restored' ? '과거 복원' : '출처 미검증';
    const box = panel(label + (row.sections ? ' · 종목 보고서' : ' · 시장 요약'));
    add(box, 'strong', '보고일 ' + fmt(row.report_date));
    add(box, 'p', [phaseLabel(row.phase), row.stage, row.provider,
      '수집 ' + fmt(row.captured_at ?? row.collected_at), '사용 가능 ' + fmt(row.available_at)].filter(Boolean).join(' · '));
    if (editorial) add(box, 'p', '참고용입니다. Agentic 판단 근거에 포함되지 않습니다.');
    for (const item of row.indicators ?? []) {
      add(box, 'p', [item.label ?? item.id, fmt(item.value) + ' ' + (item.unit ?? ''),
        item.observedAt ?? item.observationDate, item.source, item.status === 'stale' ? '갱신 대기' : null]
        .filter(Boolean).join(' · '));
    }
    if (row.summary) {
      const summary = row.summary;
      add(box, 'p', ['요약', phaseLabel(summary.phase), summary.provider, '작성 ' + fmt(summary.generatedAt),
        '수집 ' + fmt(summary.captured_at), '사용 가능 ' + fmt(summary.available_at)].filter(Boolean).join(' · '));
    }
    for (const item of row.items ?? []) {
      if (item.id) add(box, 'h3', Object.hasOwn(labels, item.id) ? labels[item.id] : item.id);
      add(box, 'p', fmt(item.text));
      if (item.indicatorIds?.length) add(box, 'p', '참조 지표 · ' + item.indicatorIds.join(', '));
      sourceLines(box, item);
    }
    for (const item of row.sections ?? []) {
      add(box, 'h3', fmt(item.title));
      add(box, 'p', fmt(item.summary));
      sourceLines(box, item);
    }
  }
  if (!macro && !dailyMacro) add(content, 'p', '시장 자료가 없습니다.');
  if (!report && !dailyReport) add(content, 'p', '종목 보고서가 없습니다.');
  if (archive) add(content, 'p', '복원 자료 ' + fmt(archive.report_date) + ' · 복원 시각 ' + fmt(archive.reconstructed_at));
}

function render(data) {
  content.replaceChildren();
  if (data.view === 'live-status') {
    add(content, 'p', '실계좌 잔고·주문·체결은 연결되지 않았습니다.');
    return chart(data);
  }
  if (data.mi) return renderMi(data.mi, selection, params => {
    selection = params;
    return refresh();
  }, {add, panel, button});
  if (data.view === 'market-intelligence') return renderMarket(data);
  if (data.view === 'agentic-decision') {
    add(content, 'p', '최근 판단 최대 30건 · retrospective는 사후 재구성입니다. 적용 여부는 모의 재생에서 확인하십시오.');
    add(content, 'p', '검증된 Agentic ON 순손익과 이익 기여도는 확인할 수 없습니다.');
    if (!data.decisions.length) add(content, 'p', '조회 가능한 판단이 없습니다.');
    for (const item of data.decisions) add(panel(fmt(item.target_date)), 'p', describe(item));
    return;
  }
  if (data.view === 'live-policy') add(content, 'p', '실전 적용 정책은 미확인입니다. 저장된 모의 정책만 미리 볼 수 있습니다.');
  if (!data.runs.length) return add(content, 'p', '저장된 모의 실행이 없습니다.');
  const select = add(content, 'select');
  select.setAttribute('aria-label', '최근 모의 실행 최대 30건');
  for (const run of data.runs) add(select, 'option', fmt(run.name) + ' · ' + fmt(run.created)).value = run.id;
  select.value = data.selected;
  select.onchange = () => refresh(select.value);
  const policy = panel('모의 정책 · ' + fmt(data.policy.name));
  add(policy, 'p', '진입 방식 ' + fmt(data.policy.entryMode) + ' · 손절(%) ' + fmt(data.policy.stop) +
    ' · 기준 ' + fmt(data.policy.stopAnchor) + '\n' + policyText(data.policy));
  if (data.view === 'paper-policy') chart(data);
}

let selection = {};
const load = selectionLoader(render, reason => {
  if (location.hash === '#/market-intelligence' && reason !== 'auth') {
    selection = {};
    content.textContent = '시황을 읽지 못했습니다. 연결과 자료 설정을 확인하고 다시 조회하십시오.';
    return;
  }
  content.textContent = reason === 'auth' ? '접근 권한과 로그인을 확인하십시오.' : '자료를 읽지 못했습니다. 저장소 준비 상태를 확인하십시오.';
});
function refresh(run) {
  observer?.disconnect();
  // Fragments are invisible to the HTTP server. Keep the original bookmark verbatim.
  if (/^#(?:dashboard|applied|editor|results|research|intelligence|market-intelligence|agentic-decision|paper-trading)(?:\/|$)/.test(location.hash)) {
    return location.replace('/index.html' + location.hash);
  }
  const links = [...document.querySelectorAll('[data-tab-id]')];
  const tab = links.find(link => link.hash === location.hash) ?? links[0];
  for (const link of links) link.setAttribute('aria-current', link === tab ? 'page' : 'false');
  $('h1').textContent = tab.textContent;
  content.textContent = '저장 자료를 읽고 있습니다.';
  if (tab.dataset.tabId !== 'market-intelligence') selection = {};
  return load({...selection, ticker: $('#ticker').value, view: tab.dataset.tabId, ...(run ? {run} : {})});
}
$('#refresh').onclick = $('#ticker').onchange = () => {
  const {offset, currentOffset, asOf, ...filters} = selection;
  selection = filters;
  return refresh();
};
window.addEventListener('hashchange', () => refresh());
refresh();
