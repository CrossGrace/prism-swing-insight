import {COMPANIES, SECTIONS} from './market-intelligence-config.mjs';

const lookup = id => document.getElementById('mi-' + id);
const dateTime = new Intl.DateTimeFormat('ko-KR', {
  dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Seoul',
});
let mounted = false;

function element(tag, text) {
  const node = document.createElement(tag);
  node.textContent = text;
  return node;
}

function renderReport(container, report) {
  if (!report) return;
  const timing = report.phase === 'preopen' ? '장전 수집' : '장전 마감 이후 수집';
  const heading = element('h2', report.report_date + ' 브리핑');
  const meta = element('p', timing + ' · ' + dateTime.format(new Date(report.collected_at))
    + ' KST · ' + report.provider);
  container.append(heading, meta);
  for (const {id, summary, sources} of report.sections) {
    const section = document.createElement('section');
    section.className = 'panel';
    section.append(element('h3', SECTIONS[id]), element('p', summary || '출처와 함께 확인된 내용이 없습니다.'));
    if (sources.length) {
      const list = document.createElement('ul');
      for (const {url, title, date} of sources) {
        if (!/^https:\/\//i.test(url)) continue;
        const item = document.createElement('li');
        const link = element('a', title);
        link.href = url;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        item.append(link);
        if (date) item.append(' · ' + date);
        list.append(item);
      }
      section.append(list);
    }
    container.append(section);
  }
}

const marketNames = {
  KOSPI_DAILY: '코스피', KOSDAQ_DAILY: '코스닥', NASDAQ: '나스닥 종합',
  SOLAR_DAILY: '미국 태양광 ETF (TAN)', SECTOR_DAILY: '국내 에너지·화학 ETF',
  CHIPS_DAILY: '국내 반도체 ETF', RATE_DECISION: '연준 금리 변경',
};
const marketNumber = new Intl.NumberFormat('ko-KR', {maximumFractionDigits: 2, signDisplay: 'exceptZero'});
const dayKst = new Intl.DateTimeFormat('en-CA', {dateStyle: 'short', timeZone: 'Asia/Seoul'});

function renderArchive(container, archive) {
  if (!archive) return;
  const panel = document.createElement('section');
  panel.className = 'panel';
  panel.append(element('h2', archive.report_date + ' 장전 시황 복원'),
    element('p', '한국시간 오전 9시 이전 자료 기준 · 해외 종가의 이용 가능 시각은 당시 정규장 종료를 기준으로 추정했습니다.'));
  const rows = document.createElement('ul');
  for (const item of archive.observations) {
    const row = document.createElement('li');
    const name = marketNames[item.series];
    const label = name && typeof item.value === 'number'
      ? name + ' ' + marketNumber.format(item.value) + (item.series === 'RATE_DECISION' ? 'bp' : '%')
      : item.value;
    row.append(label + ' · ' + (item.marketDate ?? dayKst.format(new Date(item.observedAt))) + ' · ');
    if (typeof item.url === 'string' && /^https:\/\//i.test(item.url)) {
      const link = element('a', item.source);
      link.href = item.url;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      row.append(link);
    } else {
      row.append(item.source);
    }
    rows.append(row);
  }
  if (rows.childElementCount) panel.append(rows);
  else panel.append(element('p', '해당 날짜 장전까지 확인된 자료가 없습니다.'));
  if (!archive.observations.some(item => ['NEWS', 'DART', 'ECONOMIC_EVENT'].includes(item.series))) {
    panel.append(element('p', '이 날짜에 확인한 기업 뉴스·정책 기록이 없습니다.'));
  }
  container.append(panel);
}

const macroPhase = {preopen: '장전 수집', late: '장전 마감 이후 수집', reconstructed: '과거 재구성'};
const summaryLabels = {overnight: '미국장과 밤사이 변화', events: '주요 일정', domestic: '국내시장 확인 변수'};
const macroValue = new Intl.NumberFormat('ko-KR', {maximumFractionDigits: 2});

function appendSource(parent, source, text) {
  if (!/^https:\/\//i.test(source.url ?? '')) {
    parent.append(text);
    return;
  }
  const link = element('a', text);
  link.href = source.url;
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  parent.append(link);
}

function renderMacro(container, macro, available) {
  container.replaceChildren();
  if (available === undefined) return;
  const data = element('section', '');
  const summary = element('section', '');
  data.className = summary.className = 'panel';
  data.append(element('h3', (macro ? macro.report_date + ' ' : '') + '거시경제 지표'));
  summary.append(element('h3', 'Executive Summary'));
  if (!macro) {
    data.append(element('p', available ? '저장된 지표가 없습니다.' : '거시경제 데이터 연결을 확인해 주세요.'));
    summary.append(element('p', '저장된 요약이 없습니다.'));
    container.append(data, summary);
    return;
  }
  data.append(element('p', macroPhase[macro.phase] + ' · ' + dateTime.format(new Date(macro.captured_at)) + ' KST'));
  const list = element('ul', '');
  for (const item of macro.indicators) {
    const row = element('li', '');
    appendSource(row, item, item.label);
    const value = item.value === null ? '미확인' : macroValue.format(item.value) + ' ' + item.unit;
    const change = Number.isFinite(item.changePercent) ? ' (' + marketNumber.format(item.changePercent) + '%)' : '';
    const observed = item.observedAt ? dateTime.format(new Date(item.observedAt)) + ' KST' : item.observationDate;
    row.append(' · ' + value + change + (observed ? ' · ' + observed : '')
      + (item.status === 'stale' ? ' · 갱신 대기' : '') + ' · ' + item.source);
    list.append(row);
  }
  data.append(list);
  const executive = macro.executive_summary;
  if (!executive?.items.length) summary.append(element('p', '저장된 요약이 없습니다.'));
  else {
    summary.append(element('p', macroPhase[macro.summaryPhase ?? macro.phase] + ' · ' + executive.provider));
    for (const item of executive.items) {
      const paragraph = element('p', item.text);
      summary.append(element('h4', summaryLabels[item.id] || item.id), paragraph);
      const links = element('ul', '');
      for (const source of item.sources) {
        const link = element('li', '');
        appendSource(link, source, source.title);
        if (source.publishedAt) link.append(' · ' + dateTime.format(new Date(source.publishedAt)) + ' KST');
        else if (source.date) link.append(' · ' + source.date);
        links.append(link);
      }
      for (const id of item.indicatorIds) {
        const indicator = macro.indicators.find(row => row.id === id);
        if (!indicator) continue;
        const link = element('li', '');
        appendSource(link, indicator, indicator.label);
        links.append(link);
      }
      if (links.childElementCount) summary.append(links);
    }
  }
  container.append(data, summary);
}

function renderRecords({report, archive, macro, macroAvailable} = {}) {
  renderMacro(lookup('macro'), macro, macroAvailable);
  const container = lookup('report');
  container.replaceChildren();
  renderArchive(container, archive);
  renderReport(container, report);
}

async function request(ticker, date, options) {
  const query = new URLSearchParams({ticker});
  if (date) query.set('date', date);
  const response = await fetch('/.netlify/functions/market-intelligence?' + query, options);
  if (response.status === 401) throw new Error('대시보드에 다시 로그인해 주세요.');
  const body = await response.json();
  if (!response.ok) throw new Error(body.message || '시황을 불러오지 못했습니다.');
  return body;
}

export function mountMarketIntelligence() {
  if (mounted) return;
  mounted = true;
  const company = lookup('company');
  const date = lookup('date');
  const subscription = lookup('enabled');
  const status = lookup('status');
  const retry = lookup('retry');
  let activeLoad;
  let selectedDate = '';
  company.replaceChildren(...Object.entries(COMPANIES).map(([ticker, {name}]) => new Option(name + ' · ' + ticker, ticker)));

  async function load() {
    activeLoad?.abort();
    const controller = new AbortController();
    activeLoad = controller;
    subscription.disabled = true;
    subscription.checked = false;
    retry.hidden = true;
    status.textContent = '저장된 브리핑을 불러오는 중입니다.';
    const requestedDate = selectedDate;
    renderRecords();
    try {
      const {report, archive, macro, macroAvailable, enabled, recentDates} = await request(company.value, requestedDate, {signal: controller.signal});
      if (controller.signal.aborted) return;
      subscription.checked = enabled === true;
      subscription.disabled = enabled === null;
      selectedDate = requestedDate || (macro ?? report ?? archive)?.report_date || '';
      const dates = [...new Set([...recentDates, selectedDate].filter(Boolean))].sort().reverse();
      date.replaceChildren(...(dates.length
        ? dates.map(value => new Option(value, value))
        : [new Option('저장된 날짜 없음', '')]));
      date.disabled = dates.length === 0;
      date.value = selectedDate || dates[0] || '';
      renderRecords({report, archive, macro, macroAvailable});
      status.textContent = report || archive || macro ? '' : (requestedDate ? '선택한 날짜에 저장된 시황이 없습니다.' : '아직 저장된 시황이 없습니다.');
      if (macro && !report && !archive) lookup('report').append(element('p', '선택한 날짜에 이 종목의 브리핑이 없습니다.'));
    } catch (error) {
      if (controller.signal.aborted) return;
      if (date.disabled) date.replaceChildren(new Option('저장된 날짜를 불러오지 못했습니다.', ''));
      status.textContent = error.message;
      retry.hidden = false;
    }
  }
  company.addEventListener('change', load);
  date.addEventListener('change', () => {
    selectedDate = date.value;
    void load();
  });
  lookup('latest').addEventListener('click', () => {
    selectedDate = '';
    void load();
  });
  retry.addEventListener('click', load);
  subscription.addEventListener('change', async () => {
    const ticker = company.value;
    const enabled = subscription.checked;
    const currentLoad = activeLoad;
    subscription.disabled = true;
    try {
      await request(ticker, '', {method: 'PATCH', headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({enabled})});
      if (currentLoad === activeLoad) status.textContent = enabled ? '매일 오전 8시 50분 수집에 추가했습니다.' : '정기 수집에서 제외했습니다.';
      else if (company.value === ticker) void load();
    } catch (error) {
      if (currentLoad === activeLoad) {
        subscription.checked = !enabled;
        status.textContent = error.message;
      }
    } finally {
      if (currentLoad === activeLoad) subscription.disabled = false;
    }
  });
  void load();
}
