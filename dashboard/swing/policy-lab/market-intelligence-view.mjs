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

function renderReport(report) {
  const container = lookup('report');
  container.replaceChildren();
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
    renderReport(null);
    try {
      const {report, enabled, recentDates} = await request(company.value, date.value, {signal: controller.signal});
      if (controller.signal.aborted) return;
      subscription.checked = enabled === true;
      subscription.disabled = enabled === null;
      recent.replaceChildren(new Option('최근 저장 날짜 선택', ''),
        ...recentDates.map(value => new Option(value, value)));
      recent.value = recentDates.includes(date.value) ? date.value : '';
      renderReport(report);
      status.textContent = report ? '' : (date.value ? '선택한 날짜에 저장된 브리핑이 없습니다.' : '아직 저장된 브리핑이 없습니다.');
    } catch (error) {
      if (controller.signal.aborted) return;
      recent.replaceChildren(new Option('최근 저장 날짜 선택', ''));
      status.textContent = error.message;
      retry.hidden = false;
    }
  }
  company.addEventListener('change', () => {
    date.value = '';
    recent.replaceChildren(new Option('최근 저장 날짜 선택', ''));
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
