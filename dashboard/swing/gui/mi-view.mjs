import {seriesOptions} from './mi-options.mjs';
import {SECTIONS} from '../policy-lab/market-intelligence-config.mjs';

const clock = new Intl.DateTimeFormat('sv-SE', {timeZone: 'Asia/Seoul', dateStyle: 'short', timeStyle: 'medium'});
const stamp = value => clock.format(new Date(value));
const list = value => Array.isArray(value) ? value.filter(Boolean) : [];
const origins = {fixture: '모의', reconstructed: '과거 복원', late: '사후 수집', observed: '직접 수신'};
const quality = {complete: '완료', partial: '일부', missing: '결측', error: '오류'};
const show = value => value == null || value === '' ? '미확인' : String(value);

export function metadata(row, asOf) {
  const lag = Date.parse(asOf) - Date.parse(row.captured);
  return [row.source, row.payload.provider, row.payload.content?.provider,
    '수집 ' + stamp(row.captured), '공개 ' + stamp(row.available),
    lag >= 86400000 && '수집 후 ' + Math.floor(lag / 86400000) + '일 경과',
    '버전 ' + row.vintage].filter(Boolean).join(' · ');
}

function describe(add, box, payload) {
  const content = payload.content ?? payload;
  const items = [...list(payload.indicators), ...list(payload.sections), ...list(payload.results),
    ...list(payload.filings), ...list(content.items), ...list(content)];
  if (!items.length) add(box, 'p', typeof content === 'string' ? content : '세부 자료가 없습니다.');
  for (const item of items) {
    const title = Object.hasOwn(SECTIONS, item.id) ? SECTIONS[item.id] : item.title ?? item.name ?? item.id;
    if (title) add(box, 'h3', show(title));
    add(box, 'p', item.summary ?? item.text ?? item.snippet ?? (payload.filings ? item.id :
      [show(item.value), item.unit, item.observationDate, item.status, item.source, item.provider, item.vintage].filter(Boolean).join(' · ')));
    for (const src of [...list(item.sources), ...(item.url ? [item] : [])])
      add(box, 'small', [src.date, src.title, src.url].filter(Boolean).join(' · '));
  }
}

function plot(add, box, mi) {
  if (!mi.chart) return add(box, 'p', '차트를 읽지 못했습니다.');
  if (!mi.chart.length) return add(box, 'p', '조회 시점까지 차트 자료가 없습니다.');
  const label = r => r.day + (r.slot === '1d' ? '' : ' ' + r.slot.slice(3,5) + ':' + r.slot.slice(5,7));
  const value = r => mi.series.startsWith('FRED.') ? r.payload.value : r.payload.close;
  const points = mi.chart.slice().reverse();
  const values = points.map(value), low = Math.min(...values), high = Math.max(...values);
  const last = points.at(-1);
  add(box, 'strong', label(last) + ' · ' + value(last));
  add(box, 'small', [origins[last.origin], quality[last.quality], metadata(last, mi.asOf)].join(' · '));
  if (last.day < mi.date) add(box, 'p', '기준일보다 이전 자료입니다.', 'mi-warning');
  add(box, 'p', label(points[0]) + '부터 · 최근 ' + points.length + '건 · 최저 ' + low + ' / 최고 ' + high);
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 600 120');
  svg.setAttribute('aria-label', '관측 순서별 값 · 시간 간격과 결측 구간은 반영하지 않습니다.');
  const coords = values.map((v,i) => [values.length === 1 ? 300 : 6 + i * 588 / (values.length - 1),
    high === low ? 60 : 114 - (v - low) * 108 / (high - low)]);
  function shape(tag, attrs) {
    const node = document.createElementNS(svg.namespaceURI, tag);
    for (const [k,v] of Object.entries(attrs)) node.setAttribute(k,v);
    svg.append(node);
  }
  shape('polyline', {points: coords.join(' '), fill: 'none', stroke: '#157451', 'stroke-width': 2});
  for (const [cx,cy] of coords) shape('circle', {cx, cy, r: 2.5, fill: '#157451'});
  box.append(svg);
  add(box, 'small', '관측 순서로 연결합니다. 거래 공백과 결측 간격은 표시하지 않습니다.');
  const detail = add(box, 'details');
  add(detail, 'summary', '관측값과 출처 보기');
  for (const row of mi.chart) {
    const p = row.payload;
    add(detail, 'p', label(row) + ' · ' + (mi.series.startsWith('FRED.') ? value(row) :
      ['시가','고가','저가','종가','거래량'].map((name,i) => name + ' ' +
        show([p.open,p.high,p.low,p.close,p.volume][i])).join(' · ')));
    add(detail, 'small', [origins[row.origin], quality[row.quality], metadata(row, mi.asOf), p.source, p.realtime_start, p.vintage].filter(Boolean).join(' · '));
  }
}

export function renderMi(mi, params, change, {add, panel, button}) {
  const top = panel(mi.date + ' · ' + (mi.lane === 'fixture' ? '모의 자료' : '보관 자료'));
  top.className = 'mi';
  add(top, 'p', '공개 기준 ' + stamp(mi.asOf) + ' · 모든 시각은 한국 시간입니다.');
  if (mi.date < stamp(Date.now()).slice(0,10)) add(top, 'p', '과거 조회입니다. 기준 시각 이후 공개된 자료는 제외됩니다.');
  add(top, 'p', '당시 매매 판단에 사용됐음을 입증하지 않습니다.', 'mi-warning');
  const controls = add(top, 'div', null, 'controls');
  const date = add(add(controls, 'label', '공개 기준일 '), 'input');
  date.type = 'date';
  date.value = mi.date;
  date.max = stamp(Date.now()).slice(0,10);
  date.onchange = () => date.value && change({date: date.value, series: mi.series});
  button(controls, '오늘', () => change({series: mi.series}));
  for (const issue of mi.issues) {
    const fields = ['전체 요청 중 미완료', issue.target, issue.source, issue.status, issue.reason];
    add(top, 'p', fields.filter(Boolean).join(' · '), 'mi-warning');
  }
  const chart = panel('차트 · 최대 100건');
  chart.className = 'mi';
  const select = add(chart, 'select');
  select.setAttribute('aria-label', '차트 선택');
  for (const [id,name] of Object.entries(seriesOptions)) add(select, 'option', name).value = id;
  select.value = mi.series;
  select.onchange = () => change({...params, series: select.value, asOf: mi.asOf});
  plot(add, chart, mi);
  function records(title, rows, history = false) {
    const box = panel(title);
    box.className = 'mi';
    if (!rows.length) add(box, 'p', '이 페이지에 자료가 없습니다.');
    for (const row of rows) {
      const card = add(box, history ? 'details' : 'article');
      add(card, history ? 'summary' : 'strong', row.day + ' · ' + row.entity + ' · ' + origins[row.origin] + ' · ' + quality[row.quality]);
      add(card, 'small', metadata(row, mi.asOf));
      describe(add, card, row.payload);
    }
    return box;
  }
  function pages(box, key, next) {
    if (Number(params[key])) button(box, '첫 페이지', () => change({...params, asOf: mi.asOf, [key]: 0}));
    if (Number.isInteger(next)) button(box, '다음 페이지', () => change({...params, asOf: mi.asOf, [key]: next}));
  }
  for (const [kind,title] of Object.entries({market:'거시경제',sector:'업종·테마',stock:'종목별 시황',summary:'일일 요약'}))
    records(mi.date + ' · ' + title, mi.current.filter(row => row.kind === kind));
  if (mi.currentNext != null || Number(params.currentOffset)) pages(panel('기준일 전체 자료'), 'currentOffset', mi.currentNext);
  const history = records('이전 일일 요약 · 시장과 선택 종목', mi.previous, true);
  pages(history, 'offset', mi.previousNext);
}
