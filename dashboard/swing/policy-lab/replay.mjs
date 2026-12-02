import {LADDER_DEFAULTS, prepareLadder, runLadder, validateLadder} from './capital-ladder.mjs';

export const FIELDS = [
  ['firstEntryKrw', '첫 매수 한도 (원, 0은 균등 분할)', 0, 1000000000, 1],
  ['maxAddShares', '추가매수 1회 최대 주수 (0은 제한 없음)', 0, 1000000, 1],
  ['maxPositionShares', '종목 합산 최대 보유 주수 (0은 제한 없음)', 0, 1000000, 1],
  ['dip', '3분 하락폭 (%)', 0.01, 99, 0.01],
  ['rsi', 'RSI 상한', 1, 99, 0.1],
  ['maxHoldDays', '최대 보유 거래일', 1, 3, 1],
  ['hold', '당일 최대 보유 (분)', 1, 390, 1],
  ['stop', '손절 (%)', 0.01, 99, 0.01],
  ['take', '최종 익절 목표 (%)', 0.01, 99, 0.01],
  ['maxExposurePct', '최대 투자 비중 (%)', 1, 100, 1],
  ['buyTranches', '분할매수 단계 (최대 7)', 1, 7, 1],
  ['addStepPct', '추가매수 간격 (%)', 0.01, 20, 0.01],
  ['sellTranches', '분할매도 단계 (최대 7)', 1, 7, 1],
  ['fee', '편도 수수료 (bp)', 0, 999, 0.1],
  ['tax', '매도세 (bp)', 0, 999, 0.1],
  ['slip', '편도 슬리피지 (bp)', 0, 999, 0.1],
];

export const ENTRY_MODES = {
  capitalLadder: '자본금 비중 분할매수 · 3단계 익절',
  standard: '선택한 매수 신호', breakout: '1분봉 돌파 하루 1회',
  retest: '5분봉 돌파 후 첫 되돌림', mixed: '1분봉 돌파 + 5분봉 첫 되돌림',
};

export const STRATEGIES = [
  {id: 'dipReversal', name: '하락 후 RSI 반등', detail: '기존 신호: 3분 하락폭과 RSI 상한을 함께 확인합니다.'},
  {id: 'openingRangeBreakout', name: '30분 시초 범위 돌파', detail: '첫 30분 고점을 넘고 20분 EMA 위에서 마감합니다.'},
  {id: 'priorFiveDayBreakout', name: '직전 5일 고가 돌파', detail: '완료된 이전 5거래일의 최고가를 처음 돌파합니다.'},
  {id: 'trendPullbackReclaim', name: '상승 추세 눌림 회복', detail: '이전 일봉 추세가 상승이고, 장중 20분 EMA를 다시 회복합니다.'},
  {id: 'connorsRsi2', name: '코너스 RSI(2) 눌림', detail: '15분봉 종가가 200봉 평균 위이고 RSI(2)가 10 미만일 때 진입, 5봉 평균 위에서 청산합니다.'},
  {id: 'donchianBreakout', name: '돈치안 채널 돌파', detail: '완성된 15분봉 종가가 직전 20봉 고점을 넘으면 진입, 직전 10봉 저점을 밑돌면 청산합니다.'},
  {id: 'crabelNr7', name: '크레이블 NR7 돌파', detail: '전일 연속매매장 가격 범위가 직전 7일 중 최소일 때 전일 고가 돌파로 진입하고 전일 저가 이탈로 청산합니다.'},
  {id: 'volumeBreakout', name: '거래량 동반 시초 범위 돌파', detail: '시초 범위 돌파에 같은 분 시각대 평균 대비 거래량 1.5배를 요구합니다.'},
];

export const BASELINE = {
  id: 'baseline', name: '기존 분봉 정책', dip: 0.2, rsi: 50, maxHoldDays: 1, hold: 5,
  stop: 3, take: 5, maxExposurePct: 100, buyTranches: 1, addStepPct: 1,
  entryMode: 'standard', firstEntryKrw: 0, maxAddShares: 0, maxPositionShares: 0,
  sellTranches: 1, fee: 10, tax: 20, slip: 10, strategies: ['dipReversal'],
};

export const TICKERS = new Map([['010060', 'OCI홀딩스'], ['010120', 'LS ELECTRIC']]);
export const MAX_DATASET_BYTES = 4_000_000;
const STRATEGY_IDS = new Set(STRATEGIES.map(({id}) => id));

export function validatePolicy(input) {
  const policy = {
    ...BASELINE,
    ...(input?.entryMode === 'capitalLadder' ? LADDER_DEFAULTS : {}),
    ...Object.fromEntries(Object.entries(input ?? {}).filter(([, value]) => value !== undefined)),
    entryMode: input?.entryMode ?? 'standard',
    firstEntryKrw: input?.firstEntryKrw ?? 0,
    maxAddShares: input?.maxAddShares ?? 0,
    maxPositionShares: input?.maxPositionShares ?? 0,
    strategies: Array.isArray(input?.strategies) ? [...input.strategies] : [...BASELINE.strategies],
  };
  if (!Object.hasOwn(ENTRY_MODES, policy.entryMode)) throw new Error('진입 방식을 확인하세요.');
  if (typeof policy.name !== 'string' || !policy.name.trim() || policy.name.length > 56) {
    throw new Error('정책 이름을 1~56자로 입력하세요.');
  }
  for (const [key, label, min, max] of FIELDS) {
    const value = policy[key];
    if (!Number.isFinite(value) || value < min || value > max
        || (['maxHoldDays', 'hold', 'buyTranches', 'sellTranches', 'firstEntryKrw', 'maxAddShares', 'maxPositionShares'].includes(key) && !Number.isInteger(value))) {
      throw new Error(label + ' 입력 범위를 확인하세요.');
    }
  }
  if (!Array.isArray(policy.strategies) || policy.strategies.some(id => !STRATEGY_IDS.has(id))
      || new Set(policy.strategies).size !== policy.strategies.length) {
    throw new Error('매수 신호 선택을 확인하세요.');
  }
  if (policy.entryMode === 'capitalLadder') validateLadder(policy);
  return policy;
}

function validDate(day) {
  return typeof day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(day)
    && !Number.isNaN(Date.parse(day)) && new Date(day).toISOString().slice(0, 10) === day;
}

function median(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

function prepareSession(date, bars, context, volumeHistory) {
  if (!Array.isArray(bars) || !bars.length || bars.length > 390) throw new Error(date + ' 분봉 수를 확인하세요.');
  const result = [];
  let last = '';
  let gain = 0;
  let loss = 0;
  let ema20 = null;
  let vwapNumerator = 0;
  let vwapDenominator = 0;
  let openingRangeHigh = null;

  for (const bar of bars) {
    if (!Array.isArray(bar) || bar.length !== 6) throw new Error(date + ' 분봉 형식이 다릅니다.');
    const [time, open, high, low, close, volume] = bar;
    if (typeof time !== 'string' || !/^(?:[01]\d|2[0-3])[0-5]\d00$/.test(time) || time <= last
        || ![open, high, low, close, volume].every(Number.isFinite)
        || low <= 0 || low > Math.min(open, close) || high < Math.max(open, close) || volume < 0) {
      throw new Error(date + ' 분봉의 시각 또는 가격을 확인하세요.');
    }
    last = time;
    if (volume === 0) continue;

    const minute = Number(time.slice(0, 2)) * 60 + Number(time.slice(2, 4));
    const i = result.length;
    const previous = result.at(-1);
    const change = i ? close - previous.close : 0;
    gain = i <= 14 ? gain + Math.max(change, 0) : (gain * 13 + Math.max(change, 0)) / 14;
    loss = i <= 14 ? loss + Math.max(-change, 0) : (loss * 13 + Math.max(-change, 0)) / 14;
    if (i === 14) {
      gain /= 14;
      loss /= 14;
    }
    const reversal = i >= 14 && change > 0 && minute - result[i - 3].minute === 3;
    const averageVolume = median((volumeHistory.get(time) ?? []).slice(-20));
    ema20 = ema20 === null ? close : close * (2 / 21) + ema20 * (19 / 21);
    const typical = (high + low + close) / 3;
    vwapNumerator += typical * volume;
    vwapDenominator += volume;
    const priorOpeningRangeHigh = openingRangeHigh;
    if (minute < 570) openingRangeHigh = Math.max(openingRangeHigh ?? -Infinity, high);

    result.push({
      time, minute, open, high, low, close, volume,
      dip: reversal ? (1 - close / result[i - 3].close) * 100 : 0,
      rsi: !loss ? (gain ? 100 : 50) : 100 - 100 / (1 + gain / loss),
      ema20, vwap: vwapDenominator ? vwapNumerator / vwapDenominator : null,
      relativeVolume: averageVolume ? volume / averageVolume : null,
      openingRangeHigh: minute >= 570 ? priorOpeningRangeHigh : null,
      prevSessionHigh: context.prevSessionHigh,
      priorFiveSessionHigh: context.priorFiveSessionHigh,
      dailyTrend: context.dailyTrend,
    });
  }
  if (!result.length) throw new Error(date + '에 거래량이 있는 분봉이 없습니다.');
  return result;
}

// Keep indicator history across sessions and split boundaries. Only a complete
// clock-aligned 15-minute group can emit a signal on its final minute.
function annotateSwingBars(bars, history) {
  let group = [];
  for (const bar of bars) {
    if (bar.minute % 15 === 0 || group.at(-1)?.minute !== bar.minute - 1) group = [];
    group.push(bar);
    if (bar.minute % 15 !== 14 || group.length !== 15) continue;
    const high = Math.max(...group.map(item => item.high));
    const low = Math.min(...group.map(item => item.low));
    const prior = history.candles;
    if (prior.length >= 20) {
      bar.channelEntry = bar.close > Math.max(...prior.slice(-20).map(item => item.high));
      bar.channelExit = bar.close < Math.min(...prior.slice(-10).map(item => item.low));
    }
    if (prior.length) {
      const change = bar.close - prior.at(-1).close;
      const gain = Math.max(change, 0);
      const loss = Math.max(-change, 0);
      if (prior.length === 1) {
        history.gain = gain;
        history.loss = loss;
      } else {
        history.gain = (history.gain + gain) / 2;
        history.loss = (history.loss + loss) / 2;
      }
    }
    prior.push({high, low, close: bar.close});
    if (prior.length > 200) prior.shift();
    if (prior.length === 200) {
      const sma200 = prior.reduce((sum, item) => sum + item.close, 0) / 200;
      const rsi2 = history.loss ? 100 - 100 / (1 + history.gain / history.loss) : history.gain ? 100 : 50;
      bar.connorsEntry = bar.close > sma200 && rsi2 < 10;
      bar.connorsExit = bar.close > prior.slice(-5).reduce((sum, item) => sum + item.close, 0) / 5;
    }
  }
}

function coversContinuousSession(rawBars) {
  // Support the ordinary session and the delayed opening on the exam day.
  return ['09', '10'].some(hour => {
    const first = rawBars[0][0];
    const last = String(Number(hour) + 6) + '1900';
    return (first === hour + '0000' || first === hour + '0100')
      && rawBars.some(row => row[0] === last);
  });
}

export function prepareReplay(source) {
  if (source?.version !== 1 || !TICKERS.has(source.ticker) || !validDate(source.validationStart)
      || !Array.isArray(source.sessions) || source.sessions.length < 2 || source.sessions.length > 150) {
    throw new Error('OCI홀딩스 또는 LS ELECTRIC의 1분봉 재생용 JSON 파일을 선택하세요.');
  }
  let previous = '';
  let barCount = 0;
  const daily = [];
  const swingHistory = {candles: [], gain: 0, loss: 0};
  const volumeHistory = new Map();
  const sessions = source.sessions.map((session) => {
    if (!Array.isArray(session) || session.length !== 2) throw new Error('거래일 형식이 다릅니다.');
    const [date, rawBars] = session;
    if (!validDate(date) || date <= previous) throw new Error('거래일을 중복 없이 시간순으로 입력하세요.');
    previous = date;
    const recentCloses = daily.slice(-20).map(item => item.close);
    const priorFive = daily.slice(-5);
    const sma5 = priorFive.length === 5 ? priorFive.reduce((sum, item) => sum + item.close, 0) / 5 : null;
    const sma20 = recentCloses.length === 20 ? recentCloses.reduce((sum, value) => sum + value, 0) / 20 : null;
    const previousClose = daily.at(-1)?.close ?? null;
    const priorSeven = daily.slice(-7);
    const priorDay = daily.at(-1);
    const priorNr7 = priorSeven.length === 7 && priorSeven.every(day => day.complete)
      && priorSeven.every(day => day.high - day.low >= priorDay.high - priorDay.low);
    const context = {
      prevSessionHigh: daily.at(-1)?.high ?? null,
      priorFiveSessionHigh: priorFive.length === 5 ? Math.max(...priorFive.map(item => item.high)) : null,
      dailyTrend: sma5 !== null && sma20 !== null && previousClose > sma20 && sma5 > sma20,
    };
    const bars = prepareSession(date, rawBars, context, volumeHistory);
    annotateSwingBars(bars, swingHistory);
    for (const bar of bars) {
      if (priorNr7) {
        bar.nr7High = priorDay.high;
        bar.nr7Low = priorDay.low;
      }
      const values = volumeHistory.get(bar.time) ?? [];
      values.push(bar.volume);
      if (values.length > 20) values.shift();
      volumeHistory.set(bar.time, values);
    }
    const day = {
      date, bars, complete: coversContinuousSession(rawBars),
      high: Math.max(...bars.map(bar => bar.high)),
      low: Math.min(...bars.map(bar => bar.low)),
      close: bars.at(-1).close,
    };
    daily.push(day);
    barCount += rawBars.length;
    return day;
  });
  const split = sessions.findIndex(({date}) => date >= source.validationStart);
  if (split < 1) throw new Error('탐색과 후반 구간 양쪽에 거래일이 필요합니다.');
  return {search: sessions.slice(0, split), validation: sessions.slice(split), barCount};
}

function strategySignal(id, bar, previous, policy) {
  switch (id) {
    case 'dipReversal':
      return bar.dip >= policy.dip && bar.rsi <= policy.rsi;
    case 'openingRangeBreakout':
      return bar.openingRangeHigh !== null && bar.close > bar.openingRangeHigh
        && (previous?.close ?? bar.open) <= bar.openingRangeHigh && bar.ema20 !== null && bar.close > bar.ema20;
    case 'priorFiveDayBreakout':
      return bar.priorFiveSessionHigh !== null && bar.close > bar.priorFiveSessionHigh
        && (previous?.close ?? bar.open) <= bar.priorFiveSessionHigh;
    case 'trendPullbackReclaim':
      return bar.dailyTrend && bar.ema20 !== null && bar.close > bar.ema20
        && previous?.close <= previous?.ema20;
    case 'connorsRsi2':
      return bar.connorsEntry;
    case 'donchianBreakout':
      return bar.channelEntry;
    case 'crabelNr7':
      return bar.close > bar.nr7High && (previous?.close ?? bar.nr7High) <= bar.nr7High;
    case 'volumeBreakout':
      return bar.openingRangeHigh !== null && bar.close > bar.openingRangeHigh
        && (previous?.close ?? bar.open) <= bar.openingRangeHigh && bar.ema20 !== null
        && bar.close > bar.ema20 && bar.relativeVolume !== null && bar.relativeVolume >= 1.5;
    default:
      return false;
  }
}

function signalAt(sessions, sessionIndex, barIndex, policy, retests) {
  const bars = sessions[sessionIndex].bars;
  const bar = bars[barIndex];
  const previous = bars[barIndex - 1];
  if (policy.signalMode === 'retest') return retests.has(bar) ? 'priorFiveDayBreakout' : null;
  if (policy.signalMode === 'breakout') {
    return strategySignal('priorFiveDayBreakout', bar, previous, policy) ? 'priorFiveDayBreakout' : null;
  }
  for (const strategy of STRATEGIES) {
    if (policy.strategies.includes(strategy.id) && strategySignal(strategy.id, bar, previous, policy)) {
      return strategy.id;
    }
  }
  return null;
}

const money = value => Math.round(value * 100) / 100;

// Cache only completed-bar signal flags. Replaying a different policy cannot change them.
const retestsBySession = new WeakMap();

function firstRetestBars(session) {
  if (retestsBySession.has(session)) return retestsBySession.get(session);
  const result = new Set();
  const {bars} = session;
  let armed = false;
  for (const [index, bar] of bars.entries()) {
    const level = bar.priorFiveSessionHigh;
    if (level === null) continue;
    if (armed && bar.low <= level && bar.close > level) {
      result.add(bar);
      break;
    }
    if (armed && bar.close < level) armed = false;
    if (!armed && bar.minute % 5 === 4 && index >= 4 && bar.minute - bars[index - 4].minute === 4
        && (bars[index - 5]?.close ?? bars[index - 4].open) <= level && bar.close > level) armed = true;
  }
  retestsBySession.set(session, result);
  return result;
}

export function replay(sessions, inputPolicy, initialCapital) {
  const basePolicy = validatePolicy(inputPolicy);
  const mixed = basePolicy.entryMode === 'mixed';
  const modes = mixed ? ['breakout', 'retest'] : [basePolicy.entryMode];
  const lanes = modes.map(signalMode => ({
    name: signalMode === 'standard' ? null : signalMode,
    policy: {...basePolicy, signalMode, maxExposurePct: basePolicy.maxExposurePct / modes.length},
    position: null, pendingEntry: null, pendingAdd: false, pendingExit: null, lastEntryDate: null,
  }));
  let lane = lanes[0];
  let policy = lane.policy;
  if (!Number.isSafeInteger(initialCapital) || initialCapital <= 0) {
    throw new Error('초기 현금을 1원 이상의 정수로 입력하세요.');
  }
  if (!Array.isArray(sessions) || !sessions.length || sessions.some(session => !session.bars?.length)) {
    throw new Error('시뮬레이션 거래일을 확인하세요.');
  }
  if (basePolicy.entryMode === 'capitalLadder') return runLadder(prepareLadder(sessions), basePolicy, initialCapital);
  const feeRate = policy.fee / 10_000;
  const taxRate = policy.tax / 10_000;
  const slipRate = policy.slip / 10_000;
  const trades = [];
  const events = [];
  const dailyEquity = [];
  let cash = initialCapital;
  let signals = 0;
  let peak = initialCapital;
  let maxDrawdown = 0;
  let totalRealized = 0;
  let nextCampaignId = 1;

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
    const budget = equity * policy.maxExposurePct / 100;
    const equalBudget = budget / policy.buyTranches;
    const firstBudget = policy.firstEntryKrw ? Math.min(policy.firstEntryKrw, budget) : equalBudget;
    lane.position = {
      id: String(nextCampaignId++), entryDate: date, entryTime: bar.time, entrySession: null,
      strategy, budget, firstBudget,
      addBudget: policy.firstEntryKrw ? (budget - firstBudget) / Math.max(1, policy.buyTranches - 1) : equalBudget,
      buyStages: 0, lots: [], buyValue: 0, buyCost: 0, buyShares: 0,
      sellValue: 0, sellProceeds: 0, sellShares: 0, realizedPnl: 0, hasSold: false,
      exitDate: null, exitTime: null, lastReason: null,
    };
  };

  const buyTranche = (date, bar, sessionIndex, strategy, isAdd) => {
    const fillPrice = bar.open * (1 + slipRate);
    if (isAdd) {
      const lastLot = lane.position?.lots.at(-1);
      if (!lastLot || fillPrice < lastLot.entryPrice * (1 + policy.addStepPct / 100)) return false;
    }
    if (!lane.position) {
      startCampaign(date, bar, strategy);
      lane.position.entrySession = sessionIndex;
    }
    if (lane.position.buyStages >= policy.buyTranches) return false;
    const orderBudget = isAdd ? lane.position.addBudget : lane.position.firstBudget;
    let maxSpend = Math.min(orderBudget, cash);
    if (mixed || policy.firstEntryKrw || policy.maxAddShares || policy.maxPositionShares) {
      const equity = cash + totalMark(bar.open);
      const laneRoom = equity * policy.maxExposurePct / 100 - markValue(bar.open);
      const totalRoom = equity * basePolicy.maxExposurePct / 100 - totalMark(bar.open);
      maxSpend = Math.min(maxSpend, laneRoom, totalRoom);
    }
    const addLimit = isAdd && policy.maxAddShares ? policy.maxAddShares : Infinity;
    const holdingRoom = policy.maxPositionShares ? policy.maxPositionShares - totalShares() : Infinity;
    const shares = Math.min(addLimit, holdingRoom, Math.floor(maxSpend / (fillPrice * (1 + feeRate))));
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
    if (!isAdd) lane.lastEntryDate = date;
    lane.position.buyStages += 1;
    lane.position.buyValue += gross;
    lane.position.buyCost += gross + fee;
    lane.position.buyShares += shares;
    recordEvent({date, bar, side: 'buy', reason: isAdd ? 'PYRAMID_ADD' : 'POLICY_SIGNAL',
      strategy: isAdd ? lane.position.strategy : strategy, shares, fillPrice, fee, campaignId: lane.position.id});
    return true;
  };

  const sellLot = (date, bar, lot, shares, referencePrice, reason) => {
    const fillPrice = referencePrice * (1 - slipRate);
    const gross = fillPrice * shares;
    const fee = gross * feeRate;
    const tax = gross * taxRate;
    const proceeds = gross - fee - tax;
    const basis = lot.basisPerShare * shares;
    const realizedPnl = proceeds - basis;
    cash += proceeds;
    totalRealized += realizedPnl;
    lane.position.realizedPnl += realizedPnl;
    lane.position.sellValue += gross;
    lane.position.sellProceeds += proceeds;
    lane.position.sellShares += shares;
    lane.position.hasSold = true;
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
    lane.pendingAdd = false;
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

    for (const lot of [...lane.position.lots]) {
      if (!lot.shares) continue;
      const stop = lot.entryPrice * (1 - policy.stop / 100);
      if (bar.open <= stop) {
        sellLot(date, bar, lot, lot.shares, bar.open, 'STOP_GAP');
        continue;
      }
      if (bar.low <= stop) {
        sellLot(date, bar, lot, lot.shares, stop,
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
        sellLot(date, bar, lot, Math.min(shares, lot.shares), target, gap ? 'TAKE_GAP_CAPPED' : 'TAKE_STAGE');
        lot.takeStage += 1;
      }
    }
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
    for (const [barIndex, bar] of bars.entries()) {
      for (const currentLane of lanes) {
        lane = currentLane;
        policy = lane.policy;
        if (lane.pendingExit && lane.position) {
          exitPosition(date, bar, bar.open, lane.pendingExit);
        } else if (lane.pendingEntry) {
          const pending = lane.pendingEntry;
          lane.pendingEntry = null;
          buyTranche(date, bar, sessionIndex, pending.strategy, false);
          if (lane.position) {
            lane.position.entryMinute = bar.minute;
            lane.position.nr7Low = pending.nr7Low;
          }
        } else if (lane.pendingAdd && lane.position) {
          lane.pendingAdd = false;
          buyTranche(date, bar, sessionIndex, lane.position.strategy, true);
        }
      }
      for (const currentLane of lanes) {
        lane = currentLane;
        policy = lane.policy;
        checkBarExits(date, bar, sessionIndex, barIndex === bars.length - 1);

        const position = lane.position;
        if (position?.strategy === 'connorsRsi2' && bar.connorsExit) lane.pendingExit = 'CONNORS_SMA5_EXIT';
        if (position?.strategy === 'donchianBreakout' && bar.channelExit) lane.pendingExit = 'DONCHIAN_LOW_EXIT';
        if (position?.strategy === 'crabelNr7' && bar.close < position.nr7Low) lane.pendingExit = 'NR7_LOW_EXIT';
        if (!lane.pendingExit && position && !position.hasSold && position.buyStages < policy.buyTranches) {
          const lastLot = lane.position.lots.at(-1);
          if (barIndex < bars.length - 1 && lastLot
              && bar.close >= lastLot.entryPrice * (1 + policy.addStepPct / 100)) lane.pendingAdd = true;
        }
        if (!lane.position && !lane.pendingEntry && barIndex < bars.length - 1 && (policy.signalMode !== 'breakout' || date !== lane.lastEntryDate)) {
          const strategy = signalAt(sessions, sessionIndex, barIndex, policy, retests);
          if (strategy) {
            signals += 1;
            lane.pendingEntry = {strategy, nr7Low: bar.nr7Low};
          }
        }
      }
      const highEquity = cash + totalMark(bar.high);
      peak = Math.max(peak, highEquity);
      const lowEquity = cash + totalMark(bar.low);
      maxDrawdown = Math.max(maxDrawdown, peak > 0 ? 1 - lowEquity / peak : 0);
      const equity = cash + totalMark(bar.close);
      peak = Math.max(peak, equity);
      maxDrawdown = Math.max(maxDrawdown, peak > 0 ? 1 - equity / peak : 0);
    }
    const close = bars.at(-1).close;
    const stock = totalMark(close);
    dailyEquity.push({date, cash: money(cash), shares: totalShares(), stockValue: money(stock), equity: money(cash + stock)});
  }

  const finalPrice = sessions.at(-1).bars.at(-1).close;
  const stockValue = totalMark(finalPrice);
  const endingEquity = cash + stockValue;
  const unrealizedPnl = stockValue - totalBasis();
  const winning = trades.filter(trade => trade.net > 0).map(trade => trade.net);
  const losing = trades.filter(trade => trade.net <= 0).map(trade => trade.net);
  const averageWin = winning.length ? winning.reduce((sum, value) => sum + value, 0) / winning.length : null;
  const averageLoss = losing.length ? losing.reduce((sum, value) => sum + value, 0) / losing.length : null;
  const payoffRatio = averageWin !== null && averageLoss !== null && averageLoss !== 0
    ? averageWin / Math.abs(averageLoss) : null;
  const positions = lanes.flatMap(item => {
    const position = item.position;
    if (!position) return [];
    const shares = position.lots.reduce((sum, lot) => sum + lot.shares, 0);
    const basis = position.lots.reduce((sum, lot) => sum + lot.shares * lot.basisPerShare, 0);
    return [{id: position.id, entryDate: position.entryDate, entryTime: position.entryTime,
      strategy: position.strategy, lane: item.name, shares,
      averageBuy: position.buyShares ? position.buyValue / position.buyShares : null,
      stockValue: shares * finalPrice, unrealizedPnl: shares * finalPrice - basis}];
  });
  const netLiquidationValue = cash + stockValue * (1 - slipRate) * (1 - feeRate - taxRate);

  return {
    trades, events, signals,
    dailyEquity,
    sessions: new Set(events.map(event => event.date)).size,
    net: (endingEquity / initialCapital - 1) * 100,
    drawdown: maxDrawdown * 100,
    win: trades.length ? winning.length / trades.length * 100 : null,
    averageWin, averageLoss, payoffRatio,
    initialCapital, cash, shares: totalShares(), stockValue, endingEquity,
    netLiquidationValue, liquidatedNet: (netLiquidationValue / initialCapital - 1) * 100,
    realizedPnl: totalRealized, unrealizedPnl, openPosition: positions[0] ?? null, openPositions: positions,
  };
}
