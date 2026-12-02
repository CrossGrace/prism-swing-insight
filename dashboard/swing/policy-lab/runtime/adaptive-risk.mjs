const positive = value => Number.isFinite(value) && value > 0;
const percentage = value => positive(value) && value <= 100;

export function validateAdaptiveRisk(input) {
  const {firstEntry, accountRiskPct, emergencyDrawdownPct, trailingPct, trailingAtrMultiple, addAtrMultiple, cooldownSessions} = input;
  if (!firstEntry || !['fixed', 'capitalPct', 'riskBudget'].includes(firstEntry.mode)
      || (firstEntry.mode === 'fixed' && !positive(firstEntry.amountKrw))
      || (firstEntry.mode === 'capitalPct' && !percentage(firstEntry.capitalPct))
      || !percentage(accountRiskPct) || !percentage(emergencyDrawdownPct)
      || !(trailingPct === undefined || percentage(trailingPct))
      || (trailingAtrMultiple !== undefined && (!positive(trailingAtrMultiple) || trailingPct !== undefined))
      || (addAtrMultiple !== undefined && !positive(addAtrMultiple))
      || !Number.isInteger(cooldownSessions) || cooldownSessions < 0) {
    throw new Error('Provide explicit sizing, risk, drawdown and cooldown parameters.');
  }
  return input;
}

export function firstEntryBudget(config, equity, stopPct) {
  const riskBudget = equity * config.accountRiskPct / stopPct;
  const {mode, amountKrw, capitalPct} = config.firstEntry;
  if (mode === 'fixed') return Math.min(amountKrw, riskBudget);
  if (mode === 'capitalPct') return Math.min(equity * capitalPct / 100, riskBudget);
  return riskBudget;
}

export function remainingRiskBudget(config, equity, stopPct, lanes, exitFactor) {
  let committed = 0;
  for (const {position} of lanes) {
    for (const lot of position?.lots ?? []) {
      const initialStop = lot.entryPrice * (1 - stopPct / 100);
      const protectedPrice = Math.max(initialStop, lot.trailingStop ?? 0);
      committed += lot.shares * Math.max(0, lot.basisPerShare - protectedPrice * exitFactor);
    }
  }
  return Math.max(0, equity * config.accountRiskPct / 100 - committed);
}

export function tightenTrailingStops(lots, close, config, atr14) {
  const {trailingAtrMultiple, trailingPct} = config;
  let stop;
  if (trailingAtrMultiple !== undefined && positive(atr14)) stop = close - trailingAtrMultiple * atr14;
  if (trailingPct !== undefined) stop = close * (1 - trailingPct / 100);
  if (!positive(stop)) return;
  for (const lot of lots) {
    lot.trailingStop = Math.max(lot.trailingStop ?? 0, stop);
  }
}
