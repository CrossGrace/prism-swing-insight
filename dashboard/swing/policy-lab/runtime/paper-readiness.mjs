function numeric(value, predicate) {
  if (!Number.isFinite(value)) return null;
  return predicate(value);
}

function required(value) {
  return typeof value === 'boolean' ? value : null;
}

const incidentNames = ['futureData', 'duplicateOrders', 'riskViolations', 'orderErrors'];

export function assessPaperReadiness(evidence) {
  const {validation = {}, forward = {}, repeats, worstAllowedNetPct, incidents = {}} = evidence;
  const outcomes = {
    independentValidation: required(validation.independent),
    netAfterTradingAndApiCosts: required(validation.costsVerified),
    positiveValidationReturn: numeric(validation.netPct, value => value > 0),
    profitFactor: numeric(validation.profitFactor, value => value >= 1.2),
    maxDrawdown: numeric(validation.drawdownPct, value => value >= 0 && value <= 10),
    positiveExpectancy: numeric(validation.expectancyKrw, value => value > 0),
    positiveAt30BpsSlippage: numeric(validation.netPctAt30Bps, value => value > 0),
    fiveFreshRepeats: Array.isArray(repeats) ? repeats.length >= 5 : null,
    worstRepeatWithinLimit: Array.isArray(repeats) && repeats.length >= 5 && Number.isFinite(worstAllowedNetPct)
      && repeats.every(Number.isFinite) ? Math.min(...repeats) >= worstAllowedNetPct : null,
    forwardPaperSessions: numeric(forward.sessions, value => Number.isSafeInteger(value) && value >= 20),
    forwardEvidenceReviewed: required(forward.reviewed),
    ...Object.fromEntries(incidentNames.map(name => [name, numeric(incidents[name], value => value === 0)])),
  };
  const checks = Object.fromEntries(Object.entries(outcomes).map(([name, value]) =>
    [name, value === null ? 'UNVERIFIED' : value ? 'PASS' : 'FAIL']));
  return {
    checks,
    status: Object.values(checks).every(value => value === 'PASS') ? 'READY_FOR_REVIEW' : 'HOLD',
  };
}
