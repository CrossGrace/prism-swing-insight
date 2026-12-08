import {LUNA_EFFORT, LUNA_MODEL} from './v3-decisions.mjs';
import {timestamp, openTime} from './v3-market.mjs';

export const AGENT_VERSION = 'A1';
export const AGENT_MODES = ['observed', 'retrospective'];
export const AGENT_ACTIONS = {ALLOW: '매수 허용', WAIT: '매수 보류', AVOID: '매수 회피'};
export const isAgentDay = day => typeof day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(day)
  && new Date(day).toJSON()?.slice(0, 10) === day;

export function agentDecisionId(row) {
  return [row.version, row.mode, row.ticker, row.target_date].join(':');
}

export function validAgentDecision(row, ticker, mode) {
  if (!row || row.version !== AGENT_VERSION || row.ticker !== ticker || row.mode !== mode
      || !AGENT_MODES.includes(mode) || !isAgentDay(row.target_date)
      || row.model !== LUNA_MODEL || row.effort !== LUNA_EFFORT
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
  if (!byDay.size) throw new Error('선택한 기간에 사용할 A1 판단이 없습니다. Agentic Decision에서 판단을 먼저 저장하세요.');
  return {
    mode, version: AGENT_VERSION, missing, records: [...byDay.values()],
    buy(date, minute) {
      const row = byDay.get(date);
      if (!row || row.opinion.action === 'ALLOW'
          || minute < 540 || (mode === 'observed' && openTime(date, minute) < timestamp(row.completed_at))) return null;
      return {action: 'PAUSE', requestId: agentDecisionId(row)};
    },
  };
}
