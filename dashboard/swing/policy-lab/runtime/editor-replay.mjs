import {isLadderMode, prepareLadder, runLadder} from '../capital-ladder.mjs';
import {SOURCE_ARMS} from '../v3-provider-study.mjs';
import {decisionTimeline, experienceTimeline, marketRules} from './v3-decisions.mjs';
import {historicalMarket, technicalHistory} from './v3-history-study.mjs';
import {marketTimeline, openTime, priorVolatility, timestamp} from './v3-market.mjs';
import {v3Supervisors} from './v3-study.mjs';
import {ladderSupervisor} from './v4-study.mjs';

import {macroTimeline, companyAvailability} from './macro-context.mjs';

const roles = ['market', 'buy', 'sell'];
const dateAt = at => new Date(at + 9 * 3_600_000).toISOString().slice(0, 10);

export function replayWithSupervision(ticker, all, sessions, policy, capital, evidence = {}, macroEvidence, agent) {
  const {lunaEnabled, marketEnabled, adaptivePricing, evidenceArm, restingDepth} = policy;
  if (!isLadderMode(policy.entryMode)) throw new Error('판단 옵션은 분할매수 정책에서만 사용할 수 있습니다.');
  const {market = [], decisions = [], providerDecisions = decisions} = evidence;
  if (![market, providerDecisions].every(Array.isArray) || providerDecisions.length > 4096) {
    throw new Error('시황·Agentic 재생 기록의 형식을 확인하세요.');
  }
  const technical = lunaEnabled ? technicalHistory(all, ticker) : [];
  const sourceArm = SOURCE_ARMS.find(([id]) => id === evidenceArm);
  const context = !marketEnabled ? technical
    : sourceArm ? [...technical, ...market.filter(row => sourceArm[2].includes(row.provider))]
    : evidenceArm ? historicalMarket(market, technical, evidenceArm) : [...technical, ...market];
  const sample = marketTimeline(context);
  const bounds = new Map(sessions.map(({date, bars}) => [date,
    [openTime(date, 8 * 60), openTime(date, bars.at(-1).minute + 1)]]));
  const candidate = lunaEnabled ? providerDecisions.filter(row => {
    const at = timestamp(row?.asOf);
    if (!Number.isFinite(at)) return false;
    const range = bounds.get(dateAt(at));
    if (!range || at < range[0] || timestamp(row.completedAt) >= range[1]
        || (evidenceArm && row.sourceArm !== evidenceArm)) return false;
    return row.archiveReplay !== true || (timestamp(row.responseReceivedAt) >= range[1]
      && timestamp(row.completedAt) - at === row.simulatedLatencyMs);
  }) : [];
  const sampleMacro = macroEvidence && macroTimeline(macroEvidence.rows, macroEvidence.reports);
  const macroCoverage = sampleMacro && sessions.map(({date}) => {
    const context = sampleMacro(openTime(date, 9 * 60), ticker);
    return {date, snapshotAt: context.today?.available_at ?? null, summaryDays: context.summaryDays,
      reportAt: context.company ? companyAvailability(context.company) : null};
  });
  const {accepted, audit} = decisionTimeline(candidate, ticker, sample, experienceTimeline());
  const observed = accepted.filter(row => row.status === 'OBSERVED' && !row.usesMemory);
  const slots = new Set(observed.map(row => dateAt(row.sent) + ':' + row.role));
  if (lunaEnabled) {
    const missing = sessions.find(({date}) => roles.some(role => !slots.has(date + ':' + role)));
    if (missing) throw new Error(missing.date + '의 Agentic 판단 기록이 부족합니다. 해당 기간의 기록을 불러오거나 Agentic 판단을 끄세요.');
  }
  const daysWithIndex = sessions.filter(({date, bars, sessionStartMinute}) =>
    [sessionStartMinute, ...bars.map(bar => bar.minute)].some(minute =>
      sample(openTime(date, minute), ticker).regime !== 'MISSING')).length;
  if (marketEnabled && daysWithIndex !== sessions.length) {
    throw new Error('선택 기간의 코스피·코스닥 시황 기록이 부족합니다. 해당 기간의 시황을 불러오거나 시황 판단을 끄세요.');
  }
  const useRules = marketEnabled && (!sourceArm || !lunaEnabled);
  const supervisor = adaptivePricing && policy.entryMode === 'restingLadder'
    ? v3Supervisors(ticker, sample, priorVolatility(all), observed,
      {market: lunaEnabled, buy: lunaEnabled, sell: lunaEnabled}, useRules, policy)
    : ladderSupervisor(policy, observed, (date, minute) => {
      if (!useRules) return null;
      const action = marketRules(sample(openTime(date, minute), ticker));
      return action === 'KEEP' ? null : {action, id: 'RULE_' + action};
    });
  const withAgent = agent ? {...supervisor,
    buy(date, minute) {
      return agent.buy(date, minute) ?? supervisor.buy(date, minute);
    },
  } : supervisor;
  const resting = policy.entryMode === 'restingLadder';
  const ledger = runLadder(resting ? sessions : prepareLadder(sessions), policy, capital, 0, undefined,
    {restingDepth}, withAgent);
  const applied = new Set([...ledger.events, ...(ledger.supervisorAudit ?? [])].map(row => row.decisionId));
  for (const order of ledger.orders ?? []) {
    for (const id of [order.priceDecisionId, order.decisionId, ...(order.pauseDecisionIds ?? [])]) applied.add(id);
  }
  const byId = new Map(observed.map(row => [row.id, row]));
  const evidenceById = new Map(context.map(row => [row.id, row]));
  const cost = audit.every(row => Number.isFinite(row.apiCostKrw))
    ? audit.reduce((sum, row) => sum + row.apiCostKrw, 0) : null;
  return {ledger, provider: {id: evidenceArm ?? 'EDITOR', lunaEnabled: Boolean(lunaEnabled), status:
    observed.some(row => row.archiveReplay) ? 'RETROSPECTIVE_ONLY' : 'REPLAYED',
    observations: observed.length, coverage: daysWithIndex, apiCostKrw: cost, hasLedger: true,
    net: cost === null ? null : ledger.liquidatedNet - cost / capital * 100,
    ...(macroCoverage ? {macroCoverage} : {}),
    decisions: audit.map(row => ({...row, model: byId.get(row.id)?.model,
      completedAt: byId.get(row.id)?.completedAt, applied: applied.has(row.id),
      evidence: row.evidenceIds.map(id => evidenceById.get(id)).filter(Boolean)}))}};
}
