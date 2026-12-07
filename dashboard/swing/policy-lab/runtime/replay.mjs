import {createAtr14Tracker} from './volatility.mjs';
import {firstEntryBudget, remainingRiskBudget, tightenTrailingStops, validateAdaptiveRisk} from './adaptive-risk.mjs';
import {isLadderMode, prepareLadder, runLadder} from '../capital-ladder.mjs';
import {recordedMacroOverlay} from './macro-overlay.mjs';
import {validatePolicy} from './contracts.mjs';
import {performance} from './evaluation.mjs';
import {buyPrice, money, sellFill} from './execution.mjs';
import {createPosition, markPositions} from './position.mjs';
import {checkLotExits} from './risk.mjs';
import {firstRetestBars, ruleDecisionProvider} from './strategy.mjs';

/** @typedef {{strategy: string, nr7Low?: number}} OrderIntent */

export function replay(sessions, inputPolicy, initialCapital, decisionProvider = ruleDecisionProvider, {
  executionDelayMinutes = 0, adaptiveRisk, observeTerminalSignal = false, macroDecisions, macroDecisionsBySession, ladderResearch,
} = {}) {
  const basePolicy = validatePolicy(inputPolicy);
  const adaptive = adaptiveRisk === undefined ? null : validateAdaptiveRisk(adaptiveRisk);
  const observeVolatility = adaptive?.trailingAtrMultiple || adaptive?.addAtrMultiple ? createAtr14Tracker() : null;
  const mixed = basePolicy.entryMode === 'mixed';
  const modes = mixed ? ['breakout', 'retest'] : [basePolicy.entryMode];
  const lanes = modes.map(signalMode => ({
    name: signalMode === 'standard' ? null : signalMode,
    policy: {...basePolicy, signalMode, maxExposurePct: basePolicy.maxExposurePct / modes.length},
    position: null, pendingEntry: null, pendingAdd: null, pendingExit: null, lastEntryDate: null, stoppedSession: null,
  }));
  let lane = lanes[0];
  let policy = lane.policy;
  if (!Number.isSafeInteger(initialCapital) || initialCapital <= 0) {
    throw new Error('초기 현금을 1원 이상의 정수로 입력하세요.');
  }
  if (!Array.isArray(sessions) || !sessions.length || sessions.some(session => !session.bars?.length)) {
    throw new Error('시뮬레이션 거래일을 확인하세요.');
  }
  if (!Number.isInteger(executionDelayMinutes) || executionDelayMinutes < 0 || executionDelayMinutes > 390) {
    throw new Error('Execution delay must be an integer from 0 to 390 minutes.');
  }
  const hasMacroInput = macroDecisions !== undefined || macroDecisionsBySession !== undefined;
  if (hasMacroInput && basePolicy.entryMode !== 'restingLadder') {
    throw new Error('기록된 매크로 의견은 일일 지정가 정책에서만 사용할 수 있습니다.');
  }
  if (ladderResearch !== undefined) {
    const {signalHoldDays, restingPenetrationBps, restingDepth} = ladderResearch ?? {};
    if (!ladderResearch || typeof ladderResearch !== 'object' || Array.isArray(ladderResearch)
        || Object.keys(ladderResearch).some(key => key !== 'signalHoldDays' && key !== 'restingPenetrationBps' && key !== 'restingDepth')
        || !isLadderMode(basePolicy.entryMode)
        || (signalHoldDays !== undefined && (basePolicy.entryMode !== 'capitalLadder'
          || !Number.isInteger(signalHoldDays) || signalHoldDays < 1 || signalHoldDays > 3))
        || (restingDepth !== undefined && basePolicy.entryMode !== 'restingLadder')
        || (restingPenetrationBps !== undefined && (basePolicy.entryMode !== 'restingLadder'
          || !Number.isInteger(restingPenetrationBps) || restingPenetrationBps < 0 || restingPenetrationBps > 100))) {
      throw new Error('분할매수 연구의 보유일 또는 가격 통과 조건을 확인하세요.');
    }
  }
  if (isLadderMode(basePolicy.entryMode)) {
    if (decisionProvider !== ruleDecisionProvider) {
      throw new Error('자본금 분할 정책은 자체 진입 및 청산 규칙을 사용합니다.');
    }
    if (adaptive) throw new Error('Adaptive risk is not available for capital ladder replay.');
    if (macroDecisionsBySession !== undefined && (!(macroDecisionsBySession instanceof Map) || macroDecisions !== undefined
      || sessions.some(({date}) => !macroDecisionsBySession.has(date)))) {
      throw new Error('거래일별 매크로 의견과 재생 일정을 확인하세요.');
    }
    const overlays = macroDecisionsBySession && new Map(sessions.map(({date}) => {
      const records = macroDecisionsBySession.get(date);
      const timeline = recordedMacroOverlay(records);
      if (records.some(record => record.target_session !== date)) {
        throw new Error('거래일별 매크로 의견은 대상 거래일과 일치해야 합니다.');
      }
      return [date, timeline];
    }));
    const overlay = overlays ? (date, minute) => overlays.get(date)?.(date, minute)
      : macroDecisions === undefined ? undefined : recordedMacroOverlay(macroDecisions);
    const resting = basePolicy.entryMode === 'restingLadder';
    return runLadder(resting ? sessions : prepareLadder(sessions), basePolicy, initialCapital, executionDelayMinutes,
      overlay, ladderResearch);
  }
  const feeRate = policy.fee / 10_000;
  const taxRate = policy.tax / 10_000;
  const slipRate = policy.slip / 10_000;
  const rates = {feeRate, taxRate, slipRate};
  const protectiveExitFactor = (1 - slipRate) * (1 - feeRate - taxRate);
  const trades = [];
  const events = [];
  const dailyEquity = [];
  let cash = initialCapital;
  let signals = 0;
  let peak = initialCapital;
  let maxDrawdown = 0;
  let totalRealized = 0;
  let nextCampaignId = 1;
  let accountStopped = false;

  const sharesHeld = () => lane.position?.lots.reduce((sum, lot) => sum + lot.shares, 0) ?? 0;
  const markValue = price => sharesHeld() * price;
  const totalShares = () => lanes.reduce((sum, item) =>
    sum + (item.position?.lots.reduce((n, lot) => n + lot.shares, 0) ?? 0), 0);
  const totalMark = price => totalShares() * price;
  const totalBasis = () => lanes.reduce((sum, item) => sum
    + (item.position?.lots.reduce((n, lot) => n + lot.shares * lot.basisPerShare, 0) ?? 0), 0);
  const recordEvent = ({date, bar, side, reason, strategy, shares, fillPrice, fee, tax = 0,
    realizedPnl = 0, campaignId}) => {
    const held = totalShares();
    const value = held * bar.close;
    events.push({
      id: String(events.length + 1), campaignId, lane: lane.name, date, time: bar.time, side, reason, strategy: strategy ?? null,
      price: money(fillPrice), shares, amount: money(fillPrice * shares), fee: money(fee), tax: money(tax),
      cash: money(cash), sharesHeld: held, stockValue: money(value), equity: money(cash + value),
      realizedPnl: money(realizedPnl), unrealizedPnl: money(value - totalBasis()),
    });
  };

  const startCampaign = (date, bar, strategy) => {
    const equity = cash + totalMark(bar.open);
    const sizing = adaptive ? {...policy, firstEntryKrw: firstEntryBudget(adaptive, equity, policy.stop)} : policy;
    lane.position = createPosition(String(nextCampaignId++), date, bar, strategy, sizing, equity);
  };

  const buyTranche = (date, bar, sessionIndex, strategy, minimumFill) => {
    const fillPrice = buyPrice(bar.open, slipRate);
    const isAdd = minimumFill !== undefined;
    if (isAdd && fillPrice < minimumFill) return false;
    if (!lane.position) {
      startCampaign(date, bar, strategy);
      lane.position.entrySession = sessionIndex;
    }
    if (lane.position.buyStages >= policy.buyTranches) return false;
    const orderBudget = isAdd ? lane.position.addBudget : lane.position.firstBudget;
    let maxSpend = Math.min(orderBudget, cash);
    if (adaptive || mixed || policy.firstEntryKrw || policy.maxAddShares || policy.maxPositionShares) {
      const equity = cash + totalMark(bar.open);
      const laneRoom = equity * policy.maxExposurePct / 100 - markValue(bar.open);
      const totalRoom = equity * basePolicy.maxExposurePct / 100 - totalMark(bar.open);
      maxSpend = Math.min(maxSpend, laneRoom, totalRoom);
    }
    const addLimit = isAdd && policy.maxAddShares ? policy.maxAddShares : Infinity;
    const holdingRoom = policy.maxPositionShares ? policy.maxPositionShares - totalShares() : Infinity;
    const riskShares = adaptive
      ? Math.floor(remainingRiskBudget(adaptive, cash + totalMark(bar.open), policy.stop, lanes, protectiveExitFactor)
        / (fillPrice * (1 + feeRate - (1 - policy.stop / 100) * protectiveExitFactor)))
      : Infinity;
    const shares = Math.min(riskShares, addLimit, holdingRoom, Math.floor(maxSpend / (fillPrice * (1 + feeRate))));
    if (shares < 1) {
      if (!lane.position.buyStages) lane.position = null;
      return false;
    }
    const gross = fillPrice * shares;
    const fee = gross * feeRate;
    cash -= gross + fee;
    lane.position.lots.push({
      entryPrice: fillPrice, basisPerShare: fillPrice * (1 + feeRate), shares,
      takeStage: 0, entryDate: date, entryTime: bar.time,
    });
    if (!isAdd) {
      lane.lastEntryDate = date;
      lane.stoppedSession = null;
    }
    lane.position.buyStages += 1;
    lane.position.buyValue += gross;
    lane.position.buyCost += gross + fee;
    lane.position.buyShares += shares;
    recordEvent({date, bar, side: 'buy', reason: isAdd ? 'PYRAMID_ADD' : 'POLICY_SIGNAL',
      strategy: isAdd ? lane.position.strategy : strategy, shares, fillPrice, fee, campaignId: lane.position.id});
    return true;
  };

  const sellLot = (date, bar, lot, shares, referencePrice, reason) => {
    const {fillPrice, gross, fee, tax, proceeds} = sellFill(referencePrice, shares, rates);
    const basis = lot.basisPerShare * shares;
    const realizedPnl = proceeds - basis;
    cash += proceeds;
    totalRealized += realizedPnl;
    lane.position.realizedPnl += realizedPnl;
    lane.position.sellValue += gross;
    lane.position.sellProceeds += proceeds;
    lane.position.sellShares += shares;
    lane.position.hasSold = true;
    lane.pendingAdd = null;
    lane.position.exitDate = date;
    lane.position.exitTime = bar.time;
    lane.position.lastReason = reason;
    lot.shares -= shares;
    recordEvent({date, bar, side: 'sell', reason, strategy: lane.position.strategy,
      shares, fillPrice, fee, tax, realizedPnl, campaignId: lane.position.id});
  };

  const closeCampaign = () => {
    if (!lane.position || lane.position.lots.length) return;
    const net = lane.position.buyCost ? lane.position.realizedPnl / lane.position.buyCost * 100 : 0;
    trades.push({
      id: lane.position.id, lane: lane.name, date: lane.position.entryDate, entry: lane.position.entryTime,
      buy: lane.position.buyShares ? lane.position.buyValue / lane.position.buyShares : null,
      exitDate: lane.position.exitDate, exit: lane.position.exitTime,
      sell: lane.position.sellShares ? lane.position.sellValue / lane.position.sellShares : null,
      shares: lane.position.buyShares, net, reason: lane.position.lastReason,
      strategy: lane.position.strategy, buyStages: lane.position.buyStages,
    });
    lane.position = null;
    lane.pendingAdd = null;
    lane.pendingExit = null;
  };

  const exitPosition = (date, bar, referencePrice, reason) => {
    if (!lane.position) return;
    for (const lot of [...lane.position.lots]) sellLot(date, bar, lot, lot.shares, referencePrice, reason);
    lane.position.lots = [];
    closeCampaign();
  };

  const checkBarExits = (date, bar, sessionIndex, lastBar) => {
    if (!lane.position) return;
    if (policy.maxHoldDays === 1 && bar.minute - lane.position.entryMinute >= policy.hold) {
      exitPosition(date, bar, bar.open, 'MINUTE_TIME_EXIT');
      return;
    }

    checkLotExits(lane.position.lots, bar, policy,
      (lot, shares, price, reason) => sellLot(date, bar, lot, shares, price, reason));
    lane.position.lots = lane.position.lots.filter(lot => lot.shares > 0);
    closeCampaign();
    if (!lane.position || !lastBar) return;

    const age = sessionIndex - lane.position.entrySession;
    if (policy.maxHoldDays === 1) {
      exitPosition(date, bar, bar.close, 'SESSION_END_EXIT');
    } else if (age >= policy.maxHoldDays - 1) {
      exitPosition(date, bar, bar.close, 'TIME_EXIT');
    }
  };

  for (const [sessionIndex, session] of sessions.entries()) {
    const {date, bars} = session;
    const retests = modes.includes('retest') ? firstRetestBars(session) : null;
    const dayStart = Date.parse(date) / 60_000;
    for (const [barIndex, bar] of bars.entries()) {
      const atr14 = observeVolatility?.(bar).atr14 ?? null;
      const now = dayStart + bar.minute;
      const nextExecution = now + 1 + executionDelayMinutes;
      const isDue = intent => intent && (!executionDelayMinutes || intent.executeAt <= now);
      if (adaptive && !accountStopped
          && 1 - (cash + totalMark(bar.open)) / peak >= adaptive.emergencyDrawdownPct / 100) {
        accountStopped = true;
      }
      for (const currentLane of lanes) {
        lane = currentLane;
        policy = lane.policy;
        if (accountStopped) {
          lane.pendingEntry = null;
          exitPosition(date, bar, bar.open, 'ACCOUNT_RISK_EXIT');
        } else if (lane.pendingExit && lane.position) {
          if (isDue(lane.pendingExit)) exitPosition(date, bar, bar.open, lane.pendingExit.reason);
        } else if (isDue(lane.pendingEntry)) {
          const pending = lane.pendingEntry;
          lane.pendingEntry = null;
          const allow = decisionProvider.allowEntryFill?.({
            snapshotId: pending.snapshotId, strategy: pending.strategy, date, minute: bar.minute,
          }) ?? true;
          if (allow) buyTranche(date, bar, sessionIndex, pending.strategy);
          if (lane.position) {
            lane.position.entryMinute = bar.minute;
            lane.position.nr7Low = pending.nr7Low;
          }
        } else if (isDue(lane.pendingAdd) && lane.position) {
          const {minimumFill} = lane.pendingAdd;
          lane.pendingAdd = null;
          buyTranche(date, bar, sessionIndex, lane.position.strategy, minimumFill);
        }
      }
      for (const currentLane of lanes) {
        lane = currentLane;
        policy = lane.policy;
        const existingPosition = lane.position;
        checkBarExits(date, bar, sessionIndex, barIndex === bars.length - 1);
        if (adaptive && existingPosition?.lastReason?.startsWith('STOP')) lane.stoppedSession = sessionIndex;

        const position = lane.position;
        if (position && !lane.pendingExit) {
          const reason = decisionProvider.exit({date, bar, position});
          if (reason) lane.pendingExit = {reason, executeAt: nextExecution};
        }
        if (!lane.pendingExit && !lane.pendingAdd && position && !position.hasSold && position.buyStages < policy.buyTranches) {
          const lastLot = lane.position.lots.at(-1);
          if (barIndex < bars.length - 1 && lastLot) {
            const minimumFill = adaptive?.addAtrMultiple
              ? atr14 > 0 ? lastLot.entryPrice + atr14 * adaptive.addAtrMultiple : Infinity
              : lastLot.entryPrice * (1 + policy.addStepPct / 100);
            if (bar.close >= minimumFill) lane.pendingAdd = {executeAt: nextExecution, minimumFill};
          }
        }
        const priorHigh = bar.priorFiveSessionHigh;
        const renewedBreakout = Number.isFinite(priorHigh) && bar.close > priorHigh
          && (bars[barIndex - 1]?.close ?? bar.open) <= priorHigh;
        const hasNextBar = barIndex < bars.length - 1;
        if (!accountStopped && !lane.position && !lane.pendingEntry && (hasNextBar || observeTerminalSignal)
            && (policy.signalMode !== 'breakout' || date !== lane.lastEntryDate)
            && (!adaptive || lane.stoppedSession === null || (renewedBreakout && sessionIndex - lane.stoppedSession > adaptive.cooldownSessions))) {
          /** @type {OrderIntent | null} */
          const intent = decisionProvider.entry({
            date, bar, previous: bars[barIndex - 1], policy, firstRetest: retests?.has(bar) ?? false,
          });
          if (intent && hasNextBar) {
            signals += 1;
            lane.pendingEntry = {...intent, snapshotId: date + 'T' + bar.time, executeAt: nextExecution};
          }
        }
        if (adaptive && lane.position) tightenTrailingStops(lane.position.lots, bar.close, adaptive, atr14);
      }
      const highEquity = cash + totalMark(bar.high);
      peak = Math.max(peak, highEquity);
      const lowEquity = cash + totalMark(bar.low);
      maxDrawdown = Math.max(maxDrawdown, peak > 0 ? 1 - lowEquity / peak : 0);
      const equity = cash + totalMark(bar.close);
      peak = Math.max(peak, equity);
      maxDrawdown = Math.max(maxDrawdown, peak > 0 ? 1 - equity / peak : 0);
    }
    // Intraday buy signals expire rather than opening new exposure the following day.
    if (executionDelayMinutes) {
      for (const item of lanes) {
        item.pendingEntry = null;
        item.pendingAdd = null;
      }
    }
    const close = bars.at(-1).close;
    const stock = totalMark(close);
    dailyEquity.push({date, cash: money(cash), shares: totalShares(), stockValue: money(stock), equity: money(cash + stock)});
  }

  const finalPrice = sessions.at(-1).bars.at(-1).close;
  const stockValue = totalMark(finalPrice);
  const endingEquity = cash + stockValue;
  const unrealizedPnl = stockValue - totalBasis();
  const positions = markPositions(lanes, finalPrice);
  const netLiquidationValue = cash + stockValue * (1 - slipRate) * (1 - feeRate - taxRate);

  return {
    trades, events, signals,
    dailyEquity,
    sessions: new Set(events.map(event => event.date)).size,
    net: (endingEquity / initialCapital - 1) * 100,
    drawdown: maxDrawdown * 100,
    ...performance(trades),
    initialCapital, cash, shares: totalShares(), stockValue, endingEquity,
    netLiquidationValue, liquidatedNet: (netLiquidationValue / initialCapital - 1) * 100,
    realizedPnl: totalRealized, unrealizedPnl, openPosition: positions[0] ?? null, openPositions: positions,
  };
}
