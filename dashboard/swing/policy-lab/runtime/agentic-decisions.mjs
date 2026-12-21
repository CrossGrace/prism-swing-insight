import decisionModels from './decision-models.json' with {type:'json'};
import {LUNA_EFFORT, LUNA_MODEL} from './v3-decisions.mjs';
import {timestamp, openTime} from './v3-market.mjs';

export {decisionModels};
export const validModel = (model,effort) => decisionModels.models.some(m=>m.id===model)
  && decisionModels.efforts.includes(effort);
export function modelLabel({model,effort}) {
  return validModel(model,effort) ? decisionModels.models.find(m=>m.id===model).name+' · '+effort : null;
}

export const AGENT_VERSION = 'A1-v2';
export const LEGACY_AGENT_VERSION = 'A1';
export const AGENT_VERSIONS = [AGENT_VERSION, LEGACY_AGENT_VERSION];
export const AGENT_MODES = ['observed', 'retrospective'];
export const AGENT_ACTIONS = {ALLOW: '기준 정책 운용', WAIT: 'PointA 정책 유지', AVOID: '신규 매수 회피'};
export const LEGACY_AGENT_ACTIONS = {ALLOW: '매수 허용', WAIT: '매수 보류', AVOID: '매수 회피'};
export function agentActionLabel(action, version = AGENT_VERSION) {
  return (version === LEGACY_AGENT_VERSION ? LEGACY_AGENT_ACTIONS : AGENT_ACTIONS)[action] ?? '미분류';
}
export const isAgentDay = day => typeof day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(day)
  && new Date(day).toJSON()?.slice(0, 10) === day;

export function agentDecisionId(row) {
  return [row.version, row.mode, row.ticker, row.target_date].join(':');
}

export function validAgentDecision(row, ticker, mode, version = AGENT_VERSION) {
  if (!row || !AGENT_VERSIONS.includes(version) || row.version !== version || row.ticker !== ticker || row.mode !== mode
      || !AGENT_MODES.includes(mode) || !isAgentDay(row.target_date)
      || (version === LEGACY_AGENT_VERSION ? row.model !== LUNA_MODEL || row.effort !== LUNA_EFFORT
        : !validModel(row.model,row.effort))
      || !Object.hasOwn(AGENT_ACTIONS, row.opinion?.action)
      || !Array.isArray(row.opinion?.evidence_ids) || !row.opinion.evidence_ids.length
      || !Array.isArray(row.evidence)) return false;
  const end = openTime(row.target_date, 540);
  const asOf = timestamp(row.as_of);
  const completed = timestamp(row.completed_at);
  return asOf >= openTime(row.target_date, 0) && asOf < end && completed >= asOf
    && (mode === 'observed' ? completed < end : completed >= end)
    && row.opinion.evidence_ids.every(id => row.evidence.some(item =>
      item?.id === id && timestamp(item.availableAt) <= asOf
      && (mode !== 'observed' || item.reconstructed !== true)));
}

export function agentReplay(ticker, sessions, mode, records) {
  const days = new Set(sessions.map(({date}) => date));
  const byDay = new Map();
  for (const row of records) {
    if (days.has(row?.target_date) && validAgentDecision(row, ticker, mode)) byDay.set(row.target_date, row);
  }
  const missing = [...days].filter(day => !byDay.has(day));
  if (!byDay.size) throw new Error('선택한 기간에 사용할 A1-v2 판단이 없습니다. Agentic Decision에서 판단을 먼저 저장하세요.');
  return {
    mode, version: AGENT_VERSION, missing, records: [...byDay.values()],
    buy(date, minute) {
      const row = byDay.get(date);
      if (!row || row.opinion.action !== 'AVOID'
          || minute < 540 || (mode === 'observed' && openTime(date, minute) < timestamp(row.completed_at))) return null;
      return {action: 'PAUSE', requestId: agentDecisionId(row)};
    },
  };
}
