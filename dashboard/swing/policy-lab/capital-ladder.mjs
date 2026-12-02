// Completed-minute signals and next-minute orders. All amounts are KRW.
export const DEFAULT_WEIGHTS = [10, 10, 10, 20, 20, 30, 0];
export const LADDER_FIELDS = ['weights', 'targets', 'entryDip', 'stopAnchor', 'addMode'];
export const LADDER_DEFAULTS = {
  weights: DEFAULT_WEIGHTS,
  targets: [1.5, 3, 5],
  entryDip: 2,
  stopAnchor: 'average',
  addMode: 'close',
  addStepPct: 0.75,
  stop: 5,
  slip: 20,
  fee: 10,
  tax: 20,
  buyTranches: 7,
  sellTranches: 3,
};
export function validateLadder(policy) {
  const { weights, targets, entryDip, stopAnchor, addMode } = policy;
  if (
    !Array.isArray(weights) ||
    weights.length !== 7 ||
    !weights.every((x, i) => Number.isFinite(x) && x >= 0 && (i === 6 || x > 0)) ||
    Math.abs(weights.reduce((a, b) => a + b, 0) - 100) > 1e-7
  )
    throw new Error('1~6차는 양수, 7차는 0 이상이며 일곱 비중의 합계는 100%여야 합니다.');
  if (
    !Array.isArray(targets) ||
    targets.length !== 3 ||
    !targets.every((x, i) => Number.isFinite(x) && x > (i ? targets[i - 1] : 0) && x < 100)
  )
    throw new Error('익절 목표 3개를 오름차순으로 입력하세요.');
  if (
    !Number.isFinite(entryDip) ||
    entryDip <= 0 ||
    entryDip >= 100 ||
    !['average', 'sixth'].includes(stopAnchor) ||
    !['close', 'up'].includes(addMode)
  )
    throw new Error('분할매수 조건을 확인하세요.');
}
export function prepareLadder(sessions) {
  return sessions.map(({ date, bars }) => ({
    date,
    bars: bars.map((b, i) => {
      const prior = bars.slice(Math.max(0, i - 15), i).filter((v) => b.minute - v.minute <= 15);
      const high = Math.max(...prior.map((v) => v.high)),
        low = Math.min(b.low, ...prior.map((v) => v.low));
      return {
        ...b,
        up: i > 0 && b.minute === bars[i - 1].minute + 1 && b.close > bars[i - 1].close,
        dipFromHigh: prior.length >= 10 && b.close <= (high + low) / 2 ? (1 - b.close / high) * 100 : 0,
      };
    }),
  }));
}
export function runLadder(sessions, p, initialCapital = 10000000, executionDelayMinutes = 0) {
  const weights = p.weights ?? DEFAULT_WEIGHTS;
  const stageLimit = weights[6] > 0 ? 7 : 6;
  const fee = p.fee / 10000,
    tax = p.tax / 10000,
    slip = p.slip / 10000;
  let cash = initialCapital,
    pos = null,
    realized = 0,
    peak = initialCapital,
    dd = 0,
    serial = 0,
    shares = 0,
    basis = 0;
  let maxExposure = 0,
    maxStage = 0,
    occupied = 0,
    totalBars = 0,
    maxAge = 0;
  const events = [],
    trades = [],
    dailyEquity = [],
    stageCounts = Array(7).fill(0);
  const round = (n) => Math.round(n * 100) / 100;
  const mark = (price) => {
    const equity = cash + shares * price;
    peak = Math.max(peak, equity);
    dd = Math.max(dd, 1 - equity / peak);
    maxExposure = Math.max(maxExposure, (shares * price) / equity);
  };
  function record(date, b, side, reason, n, price, commission, levy, pnl = 0) {
    events.push({
      id: String(events.length + 1),
      campaignId: pos.id,
      date,
      time: b.time,
      side,
      reason,
      strategy: '장중 눌림 반등',
      price: round(price),
      shares: n,
      amount: round(n * price),
      fee: round(commission),
      tax: round(levy),
      cash: round(cash),
      sharesHeld: shares,
      stockValue: round(shares * b.close),
      equity: round(cash + shares * b.close),
      realizedPnl: round(pnl),
      unrealizedPnl: round(shares * b.close - basis),
    });
  }
  function buy(date, b, i) {
    const stage = pos?.stage ?? 0,
      budget = pos?.budget ?? Math.min(cash, initialCapital);
    const price = b.open * (1 + slip);
    const n = Math.floor(Math.min(cash, (budget * weights[stage]) / 100) / (price * (1 + fee)));
    if (n < 1) return;
    if (!pos)
      pos = {
        id: String(++serial),
        date,
        entry: b.time,
        firstDay: i,
        budget,
        stage: 0,
        exitStage: 0,
        lastBuy: 0,
        avg: 0,
        totalCost: 0,
        buyValue: 0,
        bought: 0,
        sellValue: 0,
        sold: 0,
        realized: 0,
      };
    const gross = price * n,
      cost = gross * (1 + fee);
    pos.avg = (pos.avg * shares + gross) / (shares + n);
    cash -= cost;
    basis += cost;
    shares += n;
    pos.lastBuy = price;
    pos.totalCost += cost;
    pos.buyValue += gross;
    pos.bought += n;
    pos.stage++;
    if (pos.stage === 6) pos.sixthBuy = price;
    stageCounts[stage]++;
    maxStage = Math.max(maxStage, pos.stage);
    record(date, b, 'buy', '분할매수 ' + pos.stage + '차', n, price, gross * fee, 0);
  }
  function sell(date, b, n, ref, reason) {
    const price = ref * (1 - slip),
      gross = n * price,
      cost = (basis * n) / shares,
      after = gross * (1 - fee - tax),
      pnl = after - cost;
    pos.sold += n;
    pos.sellValue += gross;
    pos.realized += pnl;
    realized += pnl;
    basis -= cost;
    shares -= n;
    cash += after;
    record(date, b, 'sell', reason, n, price, gross * fee, gross * tax, pnl);
    if (!shares) {
      trades.push({
        id: pos.id,
        date: pos.date,
        entry: pos.entry,
        buy: pos.buyValue / pos.bought,
        exitDate: date,
        exit: b.time,
        sell: pos.sellValue / pos.sold,
        shares: pos.bought,
        net: (100 * pos.realized) / pos.totalCost,
        reason,
        buyStages: pos.stage,
      });
      pos = null;
      basis = 0;
    }
  }
  for (const [dayIndex, { date, bars }] of sessions.entries()) {
    let pending = null;
    for (const [i, b] of bars.entries()) {
      const due = pending && b.minute >= pending.minute + 1 + executionDelayMinutes;
      const order = due ? pending : null;
      if (due) pending = null;
      totalBars++;
      mark(b.open);
      const activeStop =
        pos?.stage >= 6 ? (p.stopAnchor === 'sixth' ? pos.sixthBuy : pos.avg) * (1 - p.stop / 100) : 0;
      if (
        b.open > activeStop &&
        order &&
        (executionDelayMinutes > 0 || b.minute === order.minute + 1) &&
        b.open * (1 + slip) <= order.ceiling &&
        (!pos || pos.id === order.id) &&
        (pos?.stage ?? 0) < stageLimit
      )
        buy(date, b, dayIndex);
      if (pos) {
        maxAge = Math.max(maxAge, dayIndex - pos.firstDay + 1);
        occupied++;
        mark(b.open);
        const stop =
          pos.stage >= 6 ? (p.stopAnchor === 'sixth' ? pos.sixthBuy : pos.avg) * (1 - p.stop / 100) : 0;
        if (stop && b.low <= stop) {
          const ref = Math.min(b.open, stop);
          mark(ref);
          sell(date, b, shares, ref, '6차 후 손절');
          mark(ref);
        } else {
          mark(b.low);
          // Limit exits at the target even on an opening gap. Stops take priority on a collision.
          while (pos && pos.exitStage < 3) {
            const target = pos.avg * (1 + p.targets[pos.exitStage] / 100);
            if (b.high < target) break;
            const left = 3 - pos.exitStage;
            const n = Math.ceil(shares / left);
            pos.exitStage++;
            mark(target);
            sell(date, b, n, target, '분할익절 ' + pos.exitStage + '차');
          }
          mark(b.high);
        }
      }
      mark(b.close);
      if (pending?.id && pending.id !== pos?.id) pending = null;
      if (pending || i === bars.length - 1) continue;
      if (!pos && b.up && b.dipFromHigh >= p.entryDip)
        pending = { minute: b.minute, ceiling: b.close * 1.005, id: null };
      if (pos && pos.stage < stageLimit && (p.addMode === 'close' || b.up)) {
        const ceiling = pos.lastBuy * (1 - p.addStepPct / 100);
        if (b.close <= ceiling) pending = { minute: b.minute, ceiling, id: pos.id };
      }
    }
    const close = bars.at(-1).close;
    dailyEquity.push({
      date,
      cash: round(cash),
      shares,
      stockValue: round(shares * close),
      equity: round(cash + shares * close),
    });
  }
  const final = sessions.at(-1).bars.at(-1).close,
    value = shares * final,
    endingEquity = cash + value;
  const liq = cash + value * (1 - slip) * (1 - fee - tax),
    wins = trades.filter((t) => t.net > 0),
    loss = trades.filter((t) => t.net <= 0);
  const mean = (xs) => (xs.length ? xs.reduce((a, t) => a + t.net, 0) / xs.length : null);
  const averageWin = mean(wins),
    averageLoss = mean(loss);
  return {
    trades,
    events,
    dailyEquity,
    net: 100 * (endingEquity / initialCapital - 1),
    liquidatedNet: 100 * (liq / initialCapital - 1),
    netLiquidationValue: liq,
    drawdown: 100 * dd,
    win: trades.length ? (100 * wins.length) / trades.length : null,
    averageWin,
    averageLoss,
    payoffRatio: averageLoss && averageWin ? averageWin / -averageLoss : null,
    initialCapital,
    cash,
    shares,
    stockValue: value,
    endingEquity,
    realizedPnl: realized,
    unrealizedPnl: value - basis,
    maxExposure: 100 * maxExposure,
    maxAge,
    occupiedPct: (100 * occupied) / totalBars,
    stageCounts,
    maxStage,
    openPosition: pos
      ? {
          id: pos.id,
          entryDate: pos.date,
          entryTime: pos.entry,
          shares,
          averageBuy: pos.avg,
          buyStages: pos.stage,
        }
      : null,
  };
}
