// Execute stop checks before profit targets when both can be reached in one OHLC bar.
export function checkLotExits(lots, bar, policy, sellLot) {
  for (const lot of [...lots]) {
    if (!lot.shares) continue;
    const stop = lot.trailingStop === undefined
      ? lot.entryPrice * (1 - policy.stop / 100)
      : Math.max(lot.trailingStop, lot.entryPrice * (1 - policy.stop / 100));
    if (bar.open <= stop) {
      sellLot(lot, lot.shares, bar.open, 'STOP_GAP');
      continue;
    }
    if (bar.low <= stop) {
      sellLot(lot, lot.shares, stop,
        bar.high >= lot.entryPrice * (1 + policy.take / 100 / policy.sellTranches)
          ? 'STOP_FIRST_OR_COLLISION' : 'STOP');
      continue;
    }
    while (lot.shares && lot.takeStage < policy.sellTranches) {
      const target = lot.entryPrice * (1 + policy.take * (lot.takeStage + 1) / policy.sellTranches / 100);
      if (bar.high < target) break;
      const remainingStages = policy.sellTranches - lot.takeStage;
      const shares = lot.takeStage === policy.sellTranches - 1
        ? lot.shares : Math.ceil(lot.shares / remainingStages);
      const gap = bar.open >= target;
      sellLot(lot, Math.min(shares, lot.shares), target, gap ? 'TAKE_GAP_CAPPED' : 'TAKE_STAGE');
      lot.takeStage += 1;
    }
  }
}
