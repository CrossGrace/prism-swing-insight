// Completed-minute signals and next-minute orders. All amounts are KRW.
import {krxLimit} from './runtime/krx-ticks.mjs';
export const DEFAULT_WEIGHTS = [10, 10, 10, 20, 20, 30, 0];
export const LADDER_FIELDS = ['weights', 'targets', 'entryDip', 'stopAnchor', 'addMode', 'signalHoldDays'];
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
export const RESTING_DEFAULTS = {entryDip: 4, targets: [3, 6, 9], maxHoldDays: 3};
export const isLadderMode = mode => mode === 'capitalLadder' || mode === 'restingLadder';

export function validateLadder(policy) {
  if (policy.signalHoldDays !== undefined && (!Number.isInteger(policy.signalHoldDays)
      || policy.signalHoldDays < 0 || policy.signalHoldDays > 3)) {
    throw new Error('눌림 반등 보유일은 0~3 거래일이어야 합니다.');
  }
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
  return sessions.map(({ date, bars, complete }) => ({
    date,
    complete,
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
export function runLadder(sessions, p, initialCapital = 10_000_000, executionDelayMinutes = 0, overlay, research = {}, supervisor) {
  const resting = p.entryMode === 'restingLadder';
  const holdDays = resting ? p.maxHoldDays : (research.signalHoldDays ?? p.signalHoldDays);
  const fillFactor = 1 - (research.restingPenetrationBps ?? 0) / 10_000;
  const weights = p.weights ?? DEFAULT_WEIGHTS;
  const stageLimit = weights[6] > 0 ? 7 : 6;
  if (research.frozenQuantity && (!resting || !research.fixedSessionOrders || !(research.volumeParticipation > 0 && research.volumeParticipation <= 1))) throw new Error('선주문 수량/거래량 설정 오류');
  const restingDepth = research.restingDepth ?? 1;
  if (!Number.isInteger(restingDepth) || restingDepth < 1 || restingDepth > 7) {
    throw new Error('선주문 개수는 1~7개입니다.');
  }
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
  const orders = [];
  const supervisorAudit = [];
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
      strategy: resting ? '일일 지정가 분할매수' : '장중 눌림 반등',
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
  function buy(date, b, i, price, reduction = 0, sizingPrice = price, decisionId, frozenQuantity) {
    const stage = pos?.stage ?? 0,
      budget = pos?.budget ?? Math.min(cash, initialCapital);
    const equity = cash + shares * sizingPrice;
    const room = resting ? equity * p.maxExposurePct / 100 - shares * sizingPrice : Infinity;
    const quantity = allocation => Math.min(
      resting && p.maxPositionShares ? p.maxPositionShares - shares : Infinity,
      resting && stage && p.maxAddShares ? p.maxAddShares : Infinity,
      Math.floor(Math.min(cash, room, budget * allocation / 100) / (sizingPrice * (1 + fee))),
    );
    const n = Math.max(0, Math.min(quantity(weights[stage] * (1 - reduction / 100)), frozenQuantity ?? Infinity));
    const reduced = decisionId && reduction > 0 && n < quantity(weights[stage]);
    if (n < 1) return false;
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
    if (reduced) events.at(-1).decisionId = decisionId;
    return true;
  }
  function sell(date, b, n, ref, reason, decisionId, limitFill = false) {
    const price = limitFill ? ref : ref * (1 - slip),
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
    if (decisionId) events.at(-1).decisionId = decisionId;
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
  for (const [dayIndex, {date, bars, complete, priorCompleteClose, sessionStartMinute}] of sessions.entries()) {
    let pending = null;
    const openingMinute = sessionStartMinute ?? bars[0].minute;
    const fixedExit = research.fixedSessionOrders ? supervisor?.exit?.(date, openingMinute) : undefined;
    const anchor = pos?.ladderAnchor ?? priorCompleteClose;
    const restingOrders = new Map();
    let reservedCash = cash, reservedShares = shares;
    const planningState = {cash, shares, averageBuy: pos?.avg ?? null, stage: pos?.stage ?? 0, exitStage: pos?.exitStage ?? 0, exitRemaining: pos?.exitRemaining ?? 0, campaignBudget: pos?.budget ?? Math.min(cash, initialCapital), ladderAnchor: anchor ?? null, entryDate: pos?.date ?? null, holdingDays: pos ? dayIndex - pos.firstDay : 0};
    if (research.frozenQuantity) supervisor?.sessionOpen?.(date, planningState);
    const submit = (minute, time) => {
      const first = pos?.stage ?? 0;
      if (!(anchor > 0) || pos?.exitStage || pos?.exitRemaining) return;
      const adjustment = supervisor?.order(date, minute - executionDelayMinutes);
      if (adjustment?.skip) return;
      for (let stage = first; stage < Math.min(stageLimit, first + restingDepth); stage++) {
        if (restingOrders.has(stage)) continue;
        const rawLimit = anchor * (1 - (adjustment?.entryDip ?? p.entryDip) / 100)
          * (1 - (adjustment?.spacing ?? p.addStepPct) / 100) ** stage;
        if (research.frozenQuantity && rawLimit < 1) break;
        const limit = research.frozenQuantity ? krxLimit(rawLimit, 'buy') : rawLimit;
        const order = {date, time, stage: stage + 1, limit, activeMinute: minute, status: 'EXPIRED'};
        if (research.frozenQuantity) {
          const allocation = planningState.campaignBudget * weights[stage] / 100 * (adjustment?.sizeFactor ?? 1);
          const budget = stage === 0 && p.firstEntryKrw ? Math.min(allocation, p.firstEntryKrw) : allocation;
          const room = (reservedCash + reservedShares * limit) * p.maxExposurePct / 100 - reservedShares * limit;
          const n = Math.max(0, Math.floor(Math.min(reservedCash, room, budget) / (limit * (1 + fee))));
          order.quantity = Math.min(n, p.maxPositionShares ? Math.max(0, p.maxPositionShares - reservedShares) : Infinity, stage && p.maxAddShares ? p.maxAddShares : Infinity);
          if (!order.quantity) break;
          reservedCash -= order.quantity * limit * (1 + fee); reservedShares += order.quantity;
        }
        if (adjustment?.id) order.priceDecisionId = adjustment.id;
        restingOrders.set(stage, order);
        orders.push(order);
      }
    };
    if (resting) submit(openingMinute + executionDelayMinutes, null);
    for (const [i, b] of bars.entries()) {
      let bought = false;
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
      ) {
        const decision = supervisor?.buy(date, b.minute);
        if (decision?.action === 'PAUSE') {
          supervisorAudit.push({date, time: b.time, decisionId: decision.requestId, action: 'PAUSE'});
        } else {
          const price = b.open * (1 + slip);
          buy(date, b, dayIndex, price, decision?.reduction, price, decision?.requestId);
        }
      }
      const stage = pos?.stage ?? 0;
      const stageOrder = restingOrders.get(stage);
      if (resting && stageOrder && b.minute >= stageOrder.activeMinute && b.low <= stageOrder.limit * fillFactor
          && (!activeStop || b.low > activeStop)) {
        const macro = research.fixedSessionOrders ? null : supervisor?.buy(date, b.minute) ?? overlay?.(date, b.minute);
        if (macro?.action === 'PAUSE') {
          stageOrder.pausedBy = macro.requestId;
          stageOrder.pausedTouches = (stageOrder.pausedTouches ?? 0) + 1;
          stageOrder.pauseDecisionIds ??= [];
          if (!stageOrder.pauseDecisionIds.includes(macro.requestId)) {
            stageOrder.pauseDecisionIds.push(macro.requestId);
          }
        }
        if (macro?.action !== 'PAUSE') {
          const ref = Math.min(b.open, stageOrder.limit);
          const rawPrice = Math.min(stageOrder.limit, ref * (1 + slip));
          const price = research.frozenQuantity ? Math.min(stageOrder.limit, krxLimit(rawPrice, 'sell')) : rawPrice;
          const cap = research.frozenQuantity ? Math.min(stageOrder.quantity, Math.floor(b.volume * research.volumeParticipation)) : undefined;
          const before = shares;
          bought = buy(date, b, dayIndex, price, macro?.reduction, stageOrder.limit, research.frozenQuantity ? stageOrder.priceDecisionId : undefined, cap);
          if (bought) {
            pos.ladderAnchor = anchor;
            stageOrder.status = 'FILLED';
            if (research.frozenQuantity) {
              stageOrder.filledQuantity = shares - before;
              if (stageOrder.filledQuantity < stageOrder.quantity) stageOrder.status = 'PARTIAL_CANCELLED';
            }
            stageOrder.fillTime = b.time;
            stageOrder.fillPrice = price;
            if (macro) {
              stageOrder.decisionId = macro.requestId;
              stageOrder.reductionPct = macro.reduction;
            }
            restingOrders.delete(stage);
            if (!research.fixedSessionOrders && i < bars.length - 1) submit(b.minute + 1 + executionDelayMinutes, b.time);
          }
        }
      }
      const exit = pos && (research.fixedSessionOrders ? fixedExit : supervisor?.exit?.(date, b.minute));
      if (pos) {
        maxAge = Math.max(maxAge, dayIndex - pos.firstDay + 1);
        occupied++;
        mark(bought ? pos.lastBuy : b.open);
        const stop =
          pos.stage >= 6 ? (p.stopAnchor === 'sixth' ? pos.sixthBuy : pos.avg) * (1 - p.stop / 100) : 0;
        const trail = pos.tightenedStop ?? 0;
        if (stop >= trail && stop && b.low <= stop) {
          const ref = Math.min(b.open, stop);
          mark(ref);
          sell(date, b, shares, ref, '6차 후 손절');
          mark(ref);
        } else if (trail && b.low <= trail) {
          const ref = Math.min(b.open, trail);
          mark(ref);
          sell(date, b, shares, ref, 'V3 추적 손절', pos.tightenedBy);
          mark(ref);
        } else {
          mark(b.low);
          // The intrabar high may have preceded a resting purchase.
          if (!bought) {
            // Limit exits at the target even on an opening gap. Stops take priority on a collision.
            let remainingVolume = research.frozenQuantity ? Math.floor(b.volume * research.volumeParticipation) : Infinity;
            while (pos && pos.exitStage < 3) {
              const rawTarget = pos.avg * (1 + (exit?.targets ?? p.targets)[pos.exitStage] / 100);
              const target = research.frozenQuantity ? krxLimit(rawTarget, 'sell') : rawTarget;
              // A fixed sell limit needs enough room for execution friction without selling below its limit.
              if (b.high * (research.fixedSessionOrders ? (1 - slip) : 1) < target) break;
              const left = 3 - pos.exitStage;
              const stageNumber = pos.exitStage + 1;
              const intended = research.frozenQuantity ? (pos.exitRemaining ?? Math.ceil(shares / left)) : Math.ceil(shares / left);
              const n = Math.min(intended, remainingVolume, shares);
              if (n <= 0) break;
              if (research.frozenQuantity) {
                remainingVolume -= n;
                pos.exitRemaining = n < intended ? intended - n : null;
              }
              if (!pos.exitRemaining) pos.exitStage++;
              mark(target);
              sell(date, b, n, target, '분할익절 ' + stageNumber + '차', exit?.id, research.fixedSessionOrders);
              if (pos?.exitRemaining) break;
            }
            mark(b.high);
          }
        }
      }
      if (pos?.exitStage && exit?.trailingPct && !bought) {
        const nextStop = b.close * (1 - exit.trailingPct / 100);
        if (nextStop > (pos.tightenedStop ?? 0)) {
          pos.tightenedStop = nextStop;
          pos.tightenedBy = exit.id;
        }
      }
      if (pos && holdDays && complete && i === bars.length - 1 && dayIndex - pos.firstDay + 1 >= holdDays) {
        sell(date, b, shares, b.close, 'TIME_EXIT');
      }
      mark(b.close);
      if (resting) {
        if (pos?.exitStage || pos?.exitRemaining || !pos && (bought || stage > 0)) {
          for (const outstanding of restingOrders.values()) outstanding.status = 'CANCELLED_EXIT';
          restingOrders.clear();
        }
        continue;
      }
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
    if (research.frozenQuantity) supervisor?.sessionClose?.(date, {cash, shares, averageBuy: pos?.avg ?? null, stage: pos?.stage ?? 0, exitStage: pos?.exitStage ?? 0, exitRemaining: pos?.exitRemaining ?? 0, campaignBudget: pos?.budget ?? Math.min(cash, initialCapital), ladderAnchor: pos?.ladderAnchor ?? null, entryDate: pos?.date ?? null, holdingDays: pos ? dayIndex - pos.firstDay + 1 : 0});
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
    ...(resting ? {orders} : {}),
    ...(supervisorAudit.length ? {supervisorAudit} : {}),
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
