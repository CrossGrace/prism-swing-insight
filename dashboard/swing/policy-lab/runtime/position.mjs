/** Create the PositionState for a campaign when its first order reaches execution. */
export function createPosition(id, date, bar, strategy, policy, equity) {
  const budget = equity * policy.maxExposurePct / 100;
  const equalBudget = budget / policy.buyTranches;
  const firstBudget = policy.firstEntryKrw ? Math.min(policy.firstEntryKrw, budget) : equalBudget;
  return {
    id, entryDate: date, entryTime: bar.time, entrySession: null,
    strategy, budget, firstBudget,
    addBudget: policy.firstEntryKrw ? (budget - firstBudget) / Math.max(1, policy.buyTranches - 1) : equalBudget,
    buyStages: 0, lots: [], buyValue: 0, buyCost: 0, buyShares: 0,
    sellValue: 0, sellProceeds: 0, sellShares: 0, realizedPnl: 0, hasSold: false,
    exitDate: null, exitTime: null, lastReason: null,
  };
}

export function markPositions(lanes, finalPrice) {
  return lanes.flatMap(item => {
    const position = item.position;
    if (!position) return [];
    const shares = position.lots.reduce((sum, lot) => sum + lot.shares, 0);
    const basis = position.lots.reduce((sum, lot) => sum + lot.shares * lot.basisPerShare, 0);
    return [{id: position.id, entryDate: position.entryDate, entryTime: position.entryTime,
      strategy: position.strategy, lane: item.name, shares,
      averageBuy: position.buyShares ? position.buyValue / position.buyShares : null,
      stockValue: shares * finalPrice, unrealizedPnl: shares * finalPrice - basis}];
  });
}
