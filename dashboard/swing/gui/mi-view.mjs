import {plot} from './mi-chart.mjs';
import {archiveOnly, seriesOptions} from './mi-options.mjs';
import {SECTIONS} from '../policy-lab/market-intelligence-config.mjs';

const clock = new Intl.DateTimeFormat('sv-SE', {timeZone: 'Asia/Seoul', dateStyle: 'short', timeStyle: 'medium'});
const stamp = value => clock.format(new Date(value));
const list = value => Array.isArray(value) ? value.filter(Boolean) : [];
const origins = {reconstructed: '과거 복원', late: '사후 수집', observed: '직접 수신'};
const quality = {complete: '완료', partial: '부분 자료', missing: '결측', error: '오류'};
const show = value => value == null || value === '' ? '미확인' : String(value);

export function metadata(row, asOf) {
  const lag = Date.parse(asOf) - Date.parse(row.captured);
  const captured = row.source === 'sessions.v1' ? '가져오기' : '수집';
  const p = row.payload;
  const hhmm = slot => /^\d{6}$/.test(slot) ? slot.slice(0,2) + ':' + slot.slice(2,4) : '미확인';
  const session = Number.isInteger(p.minutes) ? '분봉 ' + p.minutes + '개 합산 (' + hhmm(p.first) + '–' + hhmm(p.last) + ')' : '';
  return [row.source, p.provider, p.content?.provider, session,
    p.coverage === 'calendar_unverified' ? '거래일 전체 범위 미확인' : p.coverage,
    p.status === 'stale' && '원본 지연(stale)',
    row.payload.phase && '원본 구분 ' + row.payload.phase, row.payload.stage,
    captured + ' ' + stamp(row.captured), '공개 ' + stamp(row.available),
    row.inserted && '보관 DB 저장 ' + stamp(row.inserted),
    lag >= 86400000 && captured + ' 후 ' + Math.floor(lag / 86400000) + '일 경과',
    '버전 ' + row.vintage].filter(Boolean).join(' · ');
}

function describe(add, box, payload) {
  const content = payload.content ?? payload;
  const items = [...list(payload.indicators), ...list(payload.sections), ...list(payload.results),
    ...list(payload.filings), ...list(content.items), ...list(content)];
  if (!items.length) add(box, 'p', typeof content === 'string' ? content : '세부 자료가 없습니다.');
  for (const item of items) {
    const title = Object.hasOwn(SECTIONS, item.id) ? SECTIONS[item.id] : item.title ?? item.label ?? item.name ?? item.id;
    if (title) add(box, 'h3', show(title));
    add(box, 'p', item.summary ?? item.text ?? item.snippet ?? (payload.filings ? item.id :
      [show(item.value), item.unit, item.observationDate, item.status === 'stale' ? '원본 지연(stale)' : item.status, item.source, item.provider, item.vintage].filter(Boolean).join(' · ')));
    for (const src of [...list(item.sources), ...(item.url ? [item] : [])])
      add(box, 'small', [src.date, src.title, src.url].filter(Boolean).join(' · '));
  }
}

export function renderMi(mi, params, change, {add, panel, button}) {
  if (!archiveOnly(mi)) throw Error('archive required');
  const top = panel(mi.date + ' · 보관 자료');
  top.className = 'mi';
  add(top, 'p', '공개 기준 ' + stamp(mi.asOf) + ' · 모든 시각은 한국 시간입니다.');
  if (mi.date < stamp(Date.now()).slice(0,10)) add(top, 'p', '과거 조회입니다. 기준 시각 이후 공개된 자료는 제외됩니다.');
  if (!mi.current.length && !params.currentOffset) add(top, 'p', '기준일에 공개된 시황이 없습니다. 차트와 이전 요약은 별도로 확인하십시오.');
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
  const chart = panel('보관 차트 · ' + seriesOptions[mi.series]);
  chart.className = 'mi';
  const select = add(chart, 'select');
  select.setAttribute('aria-label', '차트 선택');
  for (const [id,name] of Object.entries(seriesOptions)) {
    if (id === 'KIS.010060' && params.ticker && params.ticker !== '010060') continue;
    add(select, 'option', name).value = id;
  }
  select.value = mi.series;
  select.onchange = () => change({...params, series: select.value, chartOffset: 0, asOf: mi.asOf});
  if (mi.series === 'KIS.010060' && !mi.chart?.length) {
    button(chart, '기존 종목 일봉 보기', () => change({...params, series:'1d', chartOffset:0, asOf:mi.asOf}));
    add(chart,'small','기존 일봉에는 분봉을 합산한 부분 자료가 있을 수 있습니다. KIS 이동평균과 연결하지 않습니다.');
  }
  const page = Number(params.chartOffset ?? 0);
  const info = row => [origins[row.origin], row.payload.status === 'stale' ? null : quality[row.quality], metadata(row, mi.asOf),
    row.payload.source, row.payload.realtime_start, row.payload.vintage].filter(Boolean).join(' · ');
  const observer = plot(add, chart, mi, info, page);
  if (page || mi.chartNext != null) {
    const controls = add(chart, 'div', null, 'controls');
    const jump = chartOffset => change({...params, asOf: mi.asOf, chartOffset});
    if (mi.chartNext != null) button(controls, '이전 구간', () => jump(mi.chartNext));
    if (page) button(controls, '다음 구간', () => jump(page - 100));
    if (page > 100) button(controls, '최신 구간', () => jump(0));
  }
  function records(title, rows, history = false) {
    const box = panel(title);
    box.className = 'mi';
    if (!rows.length) add(box, 'p', history ? '조회 가능한 이전 요약이 없습니다.' : '이 페이지에 기준일 자료가 없습니다.');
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
  return observer;
}
