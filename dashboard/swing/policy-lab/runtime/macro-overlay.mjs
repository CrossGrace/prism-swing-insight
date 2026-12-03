export const MAX_MACRO_DECISIONS = 128;
export const MAX_MACRO_BYTES = 64_000;

export function recordedMacroOverlay(records) {
  if (!Array.isArray(records) || records.length > MAX_MACRO_DECISIONS) {
    throw new Error('매크로 의견은 최대 ' + MAX_MACRO_DECISIONS + '개의 JSON 배열이어야 합니다.');
  }
  const ids = new Set();
  const timeline = records.map(record => {
    const {request_id: requestId, status, snapshot_as_of, requested_at, completed_at,
      opinion, target_session: session} = record ?? {};
    const utc = value => typeof value === 'string'
      && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)
      ? Date.parse(value) : NaN;
    const requested = utc(requested_at);
    const asOf = utc(snapshot_as_of);
    const completed = utc(completed_at);
    const expiry = utc(opinion?.next_review_at);
    const idValid = typeof requestId === 'string' && /^[a-f0-9]{64}$/.test(requestId);
    if (status !== 'OBSERVED' || record.model !== 'gpt-6-luna' || record.reasoning_effort !== 'max'
        || !idValid || ids.has(requestId)
        || opinion?.role !== 'MACRO' || opinion.ticker !== '010060' || opinion.as_of !== snapshot_as_of
        || !/^\d{4}-\d{2}-\d{2}$/.test(session ?? '')
        || !Number.isFinite(Date.parse(session)) || new Date(session).toISOString().slice(0, 10) !== session
        || !(asOf <= requested && requested <= completed)) {
      throw new Error('매크로 의견의 모델·시각·세션·중복 여부를 확인하세요.');
    }
    ids.add(requestId);
    const action = new Map([['VETO', 'PAUSE'], ['WAIT', 'REDUCE'], ['APPROVE', 'KEEP'], ['UNKNOWN', 'KEEP']]).get(opinion.decision);
    const reduction = -opinion.allocation_delta_pct_points;
    const evidence = record.macro_evidence;
    if (!['PAUSE', 'REDUCE', 'KEEP'].includes(action)
        || (action === 'REDUCE' ? !(reduction > 0 && reduction <= 3) : reduction !== 0)
        || (action !== 'KEEP' && (!(completed < expiry) || !Array.isArray(evidence)
          || !opinion.evidence_ids?.length || !Array.isArray(opinion.evidence_ids)
          || !opinion.evidence_ids.every(id => evidence.some(row => row?.id === id
            && ['RATE_DECISION', 'SECTOR_FLOW', 'MARKET_SHOCK'].includes(row.kind)
            && utc(row.available_at) <= asOf))))) {
      throw new Error('매크로 조정의 근거, 종료 시각 또는 감액 한도를 확인하세요.');
    }
    return {requestId, action, reduction, completed, expiry, session};
  }).sort((a, b) => a.completed - b.completed);
  if (new Set(timeline.map(row => row.session + ':' + row.completed)).size !== timeline.length) {
    throw new Error('동일 시각의 매크로 의견을 하나만 사용하세요.');
  }
  return (date, minute) => {
    const atOpen = Date.parse(date + 'T00:00:00+09:00') + minute * 60_000;
    const row = timeline.findLast(entry => entry.session === date && entry.completed <= atOpen);
    return row && row.action !== 'KEEP' && atOpen < row.expiry ? row : null;
  };
}
