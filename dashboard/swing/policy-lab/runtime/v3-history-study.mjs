import {prepareReplay} from './market.mjs';
import {marketTimeline, openTime, timestamp} from './v3-market.mjs';
import {runV3Study} from './v3-study.mjs';

export const HISTORY_ARMS = [
  ['B01', '기술적 지표', 'V3-E00'],
  ['B02', '기술적 지표 · 정량 시황', 'V3-E07'],
  ['B03', '기술적 지표 · Luna', 'V3-E05'],
  ['B04', '기술적 지표 · 정량 시황 · Luna', 'V3-E05'],
  ['B05', '기술적 지표 · 정량 시황 · 뉴스 · Luna', 'V3-E05'],
];
const NEWS = new Set(['NEWS', 'DART', 'ECONOMIC_EVENT']);
const isHistoricalNews = row => NEWS.has(row.series) && (row.historicalOnly === true || row.provider === 'TIME_MACHINE');
export const CADENCES = [15, 30, 60];

export function historicalMarket(market, technical, arm) {
  if (arm === 'B01' || arm === 'B03') return technical;
  return [...technical, ...market.filter(row => !NEWS.has(row.series) || arm === 'B05' && isHistoricalNews(row))];
}

export function technicalHistory(sessions, ticker) {
  return sessions.flatMap(({date, bars}) => bars.slice(5).flatMap(({minute, close}, index) => {
    const earlier = bars[index];
    if (minute - earlier.minute !== 5) return [];
    const availableAt = new Date(openTime(date, minute + 1)).toISOString();
    return [{id: 'stock-return-5m:' + ticker + ':' + availableAt, ticker, series: 'STOCK_RETURN_5M',
      value: (close / earlier.close - 1) * 100, observedAt: availableAt, availableAt,
      source: 'KIS · 확정 1분봉'}];
  }));
}

export function scheduleHistory(sessions, cadence, sample) {
  if (!CADENCES.includes(cadence)) throw new Error('지원하는 판단 간격은 15, 30, 60분입니다.');
  return sessions.flatMap(({date, sessionStartMinute, bars}) => {
    const end = bars.at(-1).minute;
    const events = [];
    // Compare all arms only where the same confirmed price input exists.
    for (let minute = sessionStartMinute + 15; minute < end; minute += cadence) {
      const at = openTime(date, minute);
      if (!sample(at).evidence.STOCK_RETURN_5M) continue;
      const asOf = new Date(at).toISOString();
      for (const [role, trigger] of [['market', 'MARKET_CHANGE'], ['buy', 'BUY_REVIEW'], ['sell', 'POSITION_REVIEW']]) {
        events.push({asOf, role, trigger, eventId: date + ':' + minute + ':' + role});
      }
    }
    return events;
  });
}

function archivedFor(record, arm, schedule, evaluationEnd) {
  const at = timestamp(record.asOf);
  const completion = timestamp(record.completedAt);
  return record.sourceArm === arm && record.archiveReplay === true && schedule.has(at)
    && completion - at === record.simulatedLatencyMs
    && timestamp(record.responseReceivedAt) > evaluationEnd;
}

export function historicalStudy(source, evidence, cadence = 30) {
  const {search, validation} = prepareReplay(source);
  const evaluationEnd = openTime(validation.at(-1).date, 24 * 60);
  const technical = technicalHistory([...search, ...validation], source.ticker);
  const sampleTechnical = marketTimeline(technical);
  const schedule = new Set(scheduleHistory(validation, cadence, at => sampleTechnical(at, source.ticker))
    .map(row => timestamp(row.asOf)));
  const market = evidence.market ?? [];
  const archived = evidence.providerDecisions ?? [];
  const news = validation.map(({date, bars}) => {
    const start = openTime(date, bars[0].minute);
    const end = openTime(date, bars.at(-1).minute + 1);
    return market.some(row => isHistoricalNews(row) && timestamp(row.availableAt) < end
      && timestamp(row.availableAt) >= start - 12 * 3600000
      && (!row.ticker || row.ticker === source.ticker));
  }).filter(Boolean).length;
  let timeline = [];
  const rows = HISTORY_ARMS.map(([id, label, policy]) => {
    const sample = historicalMarket(market, technical, id);
    const needsLuna = ['B03', 'B04', 'B05'].includes(id);
    const decisions = archived.filter(record => archivedFor(record, id, schedule, evaluationEnd));
    const report = runV3Study(source, {market: sample, decisions, ledgerArm: policy, jointRules: id === 'B04' || id === 'B05'});
    const window = report.windows.validation;
    if (id === 'B02') timeline = window.timeline;
    const result = window.rows.find(row => row.id === policy).scenarios[0];
    const observedIds = new Set(report.audit.filter(row => row.status === 'OBSERVED').map(row => row.id));
    const matched = decisions.filter(row => schedule.has(timestamp(row.asOf)) && observedIds.has(row.id));
    const coverage = new Set(matched.map(row => new Date(timestamp(row.asOf) + 9 * 3600000).toISOString().slice(0, 10))).size;
    const availability = new Set(matched.map(row => timestamp(row.asOf) + ':' + row.role));
    const requested = schedule.size * 3;
    const hasNews = id !== 'B05' || news > 0;
    const ready = result.status === 'REPLAYED' && hasNews
      && (!needsLuna || availability.size === requested && requested > 0);
    return {id, label, status: ready ? (needsLuna ? 'RETROSPECTIVE_ONLY' : 'REPLAYED') : 'INSUFFICIENT_INPUT',
      net: ready ? result.liquidatedNet : null,
      afterLunaCostNet: ready ? result.afterApiNet : null, apiCostKrw: ready ? result.apiCostKrw : null,
      coverage: needsLuna ? coverage : id === 'B02' ? window.daysWithIndex : null,
      scheduled: needsLuna ? requested : null, observations: needsLuna ? availability.size : null,
      applied: ready && needsLuna ? result.affectedDecisions.filter(id => observedIds.has(id)).length : null,
      drawdown: ready ? result.drawdown : null, riskViolations: ready ? result.violations : null,
      payoffRatio: ready ? result.payoffRatio : null, profitFactor: ready ? result.profitFactor : null,
      ...(ready && {wins: result.wins, completed: result.completed, averageWin: result.averageWin,
        averageLoss: result.averageLoss, ledger: result.ledger}),
    };
  });
  const attribution = [['B02', 'B01'], ['B03', 'B01'], ['B04', 'B02'], ['B05', 'B04']].map(([target, control]) => {
    const a = rows.find(row => row.id === target);
    const b = rows.find(row => row.id === control);
    return {target, control, deltaPct: a.net === null || b.net === null ? null : a.net - b.net,
      afterLunaCostDeltaPct: a.afterLunaCostNet === null || b.afterLunaCostNet === null
        ? null : a.afterLunaCostNet - b.afterLunaCostNet};
  });
  return {cadence, rows, attribution, timeline, newsSessions: news,
    verdict: 'HOLD', period: [validation[0].date, validation.at(-1).date]};
}
