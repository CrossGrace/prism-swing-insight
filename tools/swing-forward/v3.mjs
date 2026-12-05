import {prepareReplay} from '../../dashboard/swing/policy-lab/replay.mjs';
import {continuousSessionBounds} from '../../dashboard/swing/policy-lab/runtime/market.mjs';
import {decisionTimeline, experienceTimeline} from '../../dashboard/swing/policy-lab/runtime/v3-decisions.mjs';
import {marketTimeline, openTime, timestamp} from '../../dashboard/swing/policy-lab/runtime/v3-market.mjs';
import {runV3Study} from '../../dashboard/swing/policy-lab/runtime/v3-study.mjs';
import {digest, isDate} from './protocol.mjs';

const wrap = body => ({id: digest(body), body});
const tickerSet = new Set(['010060', '010120']);
const kind = 'swing-v3-forward';

export function lockV3({ticker, calendar, calendarSource, warmup}, engine, now = new Date()) {
  if (!tickerSet.has(ticker) || !/^[a-f0-9]{64}$/.test(engine) || !Array.isArray(calendar)
      || calendar.length < 20 || calendar.length > 100
      || !calendar.every((date, index) => isDate(date) && (!index || date > calendar[index - 1]))
      || typeof calendarSource !== 'string' || !calendarSource.trim() || calendarSource.length > 300
      || !Array.isArray(warmup) || warmup.length !== 14
      || !(openTime(warmup.at(-1)[0], 16 * 60 + 20) <= +now && +now < openTime(calendar[0], 0))) {
    throw new Error('Freeze 20–100 future KRX sessions, an attributed calendar and 14 completed warmup sessions.');
  }
  const dataset = {version: 1, ticker, validationStart: calendar[0], sessions: [...warmup, [calendar[0], warmup.at(-1)[1]]]};
  if (!prepareReplay(dataset).search.every(({complete}) => complete)) throw new Error('Incomplete warmup.');
  return wrap({kind, version: 1, ticker, calendar, calendarSource, warmup, engine, lockedAt: now.toISOString()});
}

export function checkPlan(locked, engine) {
  if (locked?.body?.kind !== kind || locked.body.engine !== engine || digest(locked.body) !== locked.id
      || lockV3(locked.body, engine, new Date(locked.body.lockedAt)).id !== locked.id) {
    throw new Error('V3 frozen plan or engine mismatch.');
  }
  return locked.body;
}

export function recordV3(locked, previous, input, now = new Date()) {
  const {calendar, ticker, warmup, lockedAt} = locked.body;
  const index = previous ? previous.body.index + 1 : 0;
  const {date, source, bars, market = [], decisions = [], experience = []} = input;
  const bounds = Array.isArray(bars) && continuousSessionBounds(bars);
  const cutoff = bounds && openTime(date, bounds.last + 1);
  if (!date || date !== calendar[index] || typeof source !== 'string' || !source.trim() || source.length > 300
      || !bounds || !(cutoff <= +now && +now < openTime(date, 1440))
      || bars.at(-1)[0] !== String(Math.floor(bounds.last / 60)) + '1900') {
    throw new Error('Capture the expected complete session on the same KST trading date.');
  }
  prepareReplay({version: 1, ticker, validationStart: date, sessions: [warmup.at(-1), [date, bars]]});
  const snapshot = marketTimeline(market);
  const memory = experienceTimeline(experience);
  if (!market.every(row => row.historicalOnly !== true && row.provider !== 'TIME_MACHINE' && timestamp(row.availableAt) <= +now)
      || !experience.every(row => timestamp(row.availableAt) <= +now)
      || !decisions.every(row => row.archiveReplay !== true && row.ticker === ticker && timestamp(row.asOf) >= openTime(date, 8 * 60)
        && timestamp(row.requestedAt) >= timestamp(lockedAt) && timestamp(row.completedAt) <= cutoff)) {
    throw new Error('Evidence collection time must match the frozen session and cutoff.');
  }
  const {audit} = decisionTimeline(decisions, ticker, snapshot, memory);
  const badDecision = audit.some(row => !['OBSERVED', 'TIMEOUT', 'ERROR'].includes(row.status));
  if (badDecision) throw new Error('Invalid V3 timed decision or unsupported evidence.');
  return wrap({kind: 'swing-v3-capture', planId: locked.id, previousId: previous?.id ?? locked.id,
    index, capturedAt: now.toISOString(), date, source, bars, market, decisions, experience});
}

function uniqueEvidence(values) {
  const unique = new Map();
  for (const value of values) {
    const previous = unique.get(value.id);
    if (previous && digest(value) !== digest(previous)) throw new Error('Evidence identity was reused with changed content.');
    unique.set(value.id, value);
  }
  return [...unique.values()];
}

export function reportV3Forward(locked, captures, engine) {
  const study = checkPlan(locked, engine);
  let previous = null;
  const decisions = new Set();
  for (const row of captures) {
    if (recordV3(locked, previous, row.body, new Date(row.body.capturedAt)).id !== row.id
        || row.body.decisions.some(({id}) => decisions.has(id))) throw new Error('V3 capture chain or Luna identity mismatch.');
    row.body.decisions.forEach(({id}) => decisions.add(id));
    previous = row;
  }
  const market = uniqueEvidence(captures.flatMap(row => row.body.market));
  const experience = uniqueEvidence(captures.flatMap(row => row.body.experience));
  const comparison = !captures.length ? null : runV3Study({
    version: 1, ticker: study.ticker, validationStart: study.calendar[0],
    sessions: [...study.warmup, ...captures.map(row => [row.body.date, row.body.bars])],
  }, {market, experience, decisions: captures.flatMap(row => row.body.decisions)});
  const ready = comparison?.readiness.review;
  const covered = comparison?.windows.validation.daysWithIntradayIndex ?? 0;
  const enough = captures.length >= 20 && covered === captures.length;
  const reachesCriteria = ready && ready.aboveM11 === true && ready.positiveLunaDelta === true
    && ready.drawdownWithinM11 === true && ready.profitFactorTarget === true && ready.testedRiskViolations === 0;
  return {version: 1, schema: 'prism-swing-v3-forward', planId: locked.id, terminalId: previous?.id ?? locked.id,
    ticker: study.ticker, planned: study.calendar.length, captured: captures.length, covered,
    range: [study.calendar[0], study.calendar.at(-1)], comparison,
    verdict: enough && reachesCriteria ? 'OPERATOR_REVIEW' : 'HOLD',
    gates: {initialCoverage: enough, completeFrozenCalendar: captures.length === study.calendar.length,
      additional60Sessions: captures.length >= 80, result: !!reachesCriteria}};
}
