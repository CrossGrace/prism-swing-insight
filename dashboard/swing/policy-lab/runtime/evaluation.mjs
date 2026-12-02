export function performance(trades) {
  const winning = trades.filter(trade => trade.net > 0).map(trade => trade.net);
  const losing = trades.filter(trade => trade.net <= 0).map(trade => trade.net);
  const averageWin = winning.length ? winning.reduce((sum, value) => sum + value, 0) / winning.length : null;
  const averageLoss = losing.length ? losing.reduce((sum, value) => sum + value, 0) / losing.length : null;
  const payoffRatio = averageWin !== null && averageLoss !== null && averageLoss !== 0
    ? averageWin / Math.abs(averageLoss) : null;

  return {
    win: trades.length ? winning.length / trades.length * 100 : null,
    averageWin, averageLoss, payoffRatio,
  };
}
