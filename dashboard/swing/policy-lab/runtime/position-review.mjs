const noOrder = Object.freeze({status: 'HOLD'});
const positive = value => Number.isFinite(value) && value > 0;
const validCount = value => Number.isSafeInteger(value) && value >= 0;

/**
 * Validate an advisory action against a deterministic, already calculated position
 * snapshot. Only an eligible rule add or a risk-reducing review can be accepted.
 */
export function reviewPositionIntent(state, intent) {
  if (!state || !validCount(state.shares) || !positive(state.mark) || !positive(state.protectiveStop)) {
    return {status: 'REJECTED', reason: 'INVALID_POSITION'};
  }
  if (state.hardExitReason || (state.shares && state.mark <= state.protectiveStop)) {
    return {status: 'RULE_EXIT', reason: state.hardExitReason || 'PROTECTIVE_STOP'};
  }
  if (typeof state.id !== 'string' || !state.id || !validCount(state.buyStages) || !validCount(state.maxStages)
      || state.maxStages > 7 || state.buyStages > state.maxStages || !validCount(state.availableAddShares)) {
    return {status: 'REJECTED', reason: 'INVALID_POSITION'};
  }
  if (!intent || !state.shares || intent.action === 'HOLD' || intent.action === 'WAIT') return noOrder;
  const time = Date.parse(state.asOf);
  const observed = Date.parse(intent.asOf);
  const validUntil = Date.parse(intent.validUntil);
  if (!Number.isFinite(time) || !Number.isFinite(observed) || !Number.isFinite(validUntil)
      || observed !== time || time >= validUntil || intent.positionId !== state.id) {
    return {status: 'REJECTED', reason: 'STALE_OR_WRONG_POSITION'};
  }
  switch (intent.action) {
    case 'CANCEL_ADD':
      return {status: 'REVIEW', action: 'CANCEL_ADD'};
    case 'ADD':
    case 'ADJUST_SIZE': {
      if (!state.canAdd || state.buyStages >= state.maxStages || !validCount(intent.shares)
          || !intent.shares || intent.shares > state.availableAddShares) {
        return {status: 'REJECTED', reason: 'ADD_OUTSIDE_RULE_BUDGET'};
      }
      return {status: 'REVIEW', action: 'ADD', shares: intent.shares};
    }
    case 'TAKE_PARTIAL':
      if (!validCount(intent.shares) || !intent.shares || intent.shares >= state.shares) {
        return {status: 'REJECTED', reason: 'INVALID_PARTIAL_SIZE'};
      }
      return {status: 'REVIEW', action: 'TAKE_PARTIAL', shares: intent.shares};
    case 'EXIT_EARLY':
      return {status: 'REVIEW', action: 'EXIT_EARLY', shares: state.shares};
    case 'TIGHTEN_STOP':
      if (!positive(intent.stop) || intent.stop <= state.protectiveStop || intent.stop >= state.mark) {
        return {status: 'REJECTED', reason: 'STOP_MUST_TIGHTEN'};
      }
      return {status: 'REVIEW', action: 'TIGHTEN_STOP', stop: intent.stop};
    default:
      return {status: 'REJECTED', reason: 'UNSUPPORTED_ACTION'};
  }
}
