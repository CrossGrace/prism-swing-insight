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

function renderRecords({report, archive} = {}) {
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
  const recent = lookup('recent');
  const subscription = lookup('enabled');
  const status = lookup('status');
  const retry = lookup('retry');
  let activeLoad;
  company.replaceChildren(...Object.entries(COMPANIES).map(([ticker, {name}]) => new Option(name + ' · ' + ticker, ticker)));

  async function load() {
    activeLoad?.abort();
    const controller = new AbortController();
    activeLoad = controller;
    subscription.disabled = true;
    subscription.checked = false;
    retry.hidden = true;
    status.textContent = '저장된 브리핑을 불러오는 중입니다.';
    renderRecords();
    try {
      const {report, archive, enabled, recentDates} = await request(company.value, date.value, {signal: controller.signal});
      if (controller.signal.aborted) return;
      subscription.checked = enabled === true;
      subscription.disabled = enabled === null;
      recent.replaceChildren(new Option('조회 날짜 선택', ''),
        ...recentDates.map(value => new Option(value, value)));
      recent.value = recentDates.includes(date.value) ? date.value : '';
      renderRecords({report, archive});
      status.textContent = report || archive ? '' : (date.value ? '선택한 날짜에 저장된 브리핑이 없습니다.' : '아직 저장된 브리핑이 없습니다.');
    } catch (error) {
      if (controller.signal.aborted) return;
      recent.replaceChildren(new Option('조회 날짜 선택', ''));
      status.textContent = error.message;
      retry.hidden = false;
    }
  }
  company.addEventListener('change', () => {
    date.value = '';
    recent.replaceChildren(new Option('조회 날짜 선택', ''));
    void load();
  });
  date.addEventListener('change', load);
  recent.addEventListener('change', () => {
    date.value = recent.value;
    void load();
  });
  lookup('latest').addEventListener('click', () => {
    date.value = '';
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
      if (currentLoad === activeLoad) status.textContent = enabled ? '매일 오전 7시 35분 수집에 추가했습니다.' : '정기 수집에서 제외했습니다.';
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
