import {prepareReplay} from './market.mjs';

const emaPeriods = [5, 10, 20, 60];
const pct = (value, base) => Number.isFinite(value) && Number.isFinite(base) && base > 0
  ? (value / base - 1) * 100 : null;
const round4 = value => value === null ? null : Math.round(value * 10_000) / 10_000;
const positive = value => Number.isFinite(value) && value > 0;
const availableBy = (value, cutoff) => typeof value === 'string'
  && /(?:Z|[+-]\d{2}:\d{2})$/.test(value) && Date.parse(value) <= Date.parse(cutoff);
const extrema = (values, key, fn) => fn(...values.map(bar => bar[key]));

function relativeStrength(previous, anchor, benchmark, asOf) {
  if (!previous?.complete || !anchor?.complete) return null;
  const recent = benchmark.get(previous.date);
  const earlier = benchmark.get(anchor.date);
  if (![recent, earlier].every(row => row?.complete === true && positive(row.close)
      && availableBy(row.availableAt, asOf))) return null;
  const stockChange = pct(previous.close, anchor.close);
  const benchmarkChange = pct(recent.close, earlier.close);
  return round4(stockChange - benchmarkChange);
}

/**
 * Observe stock minutes as they finish. Benchmark inputs must contain completed
 * daily quotes keyed by session date and their first available KST timestamp.
 */
export function* minuteFeatureSnapshots(dataset, {
  kospi = new Map(), sector = new Map(), microstructure = new Map(),
} = {}) {
  const {search, validation} = prepareReplay(dataset);
  const completedSessions = [];
  const ema = emaPeriods.map(period => ({period, value: null, history: []}));
  const ranges = [];
  const recentBars = [];
  let previousClose = null;
  let count = 0;
  for (const session of [...search, ...validation]) {
    const previous = completedSessions.at(-1);
    const previousSeven = completedSessions.slice(-7);
    const range = previous?.high - previous?.low;
    const nr7 = previousSeven.length === 7 && previousSeven.every(day => day.complete)
      ? previousSeven.every(day => day.high - day.low >= range) : null;
    const openingGapPct = pct(session.bars[0].open, previous?.close);
    let breakoutLevel = null;

    for (const [index, bar] of session.bars.entries()) {
      const closesAt = new Date(Date.parse(session.date) + (bar.minute + 1) * 60_000);
      const asOf = closesAt.toISOString().slice(0, 19) + '+09:00';
      const trueRange = previousClose === null ? null
        : Math.max(bar.high - bar.low, Math.abs(bar.high - previousClose), Math.abs(bar.low - previousClose));
      if (trueRange !== null) {
        ranges.push(trueRange);
        if (ranges.length > 14) ranges.shift();
      }
      const atr14 = ranges.length === 14 ? ranges.reduce((sum, value) => sum + value, 0) / 14 : null;
      count += 1;
      const trend = Object.fromEntries(ema.map(metric => {
        const {period} = metric;
        const alpha = 2 / (period + 1);
        metric.value = metric.value === null ? bar.close : bar.close * alpha + metric.value * (1 - alpha);
        const value = count >= period ? metric.value : null;
        const slope10Pct = pct(value, metric.history[0]);
        metric.history.push(value);
        if (metric.history.length > 10) metric.history.shift();
        return [period, {value, slope10Pct}];
      }));

      const previousHigh = bar.priorFiveSessionHigh;
      const breakout = previousHigh === null ? null
        : bar.close > previousHigh && (index ? session.bars[index - 1].close : bar.open) <= previousHigh;
      const failedBreakout = breakoutLevel !== null && bar.close <= breakoutLevel;
      if (failedBreakout) breakoutLevel = null;
      if (breakout) breakoutLevel = previousHigh;

      recentBars.push(bar);
      if (recentBars.length > 10) recentBars.shift();
      const older = recentBars.slice(0, 5);
      const newer = recentBars.slice(5);
      const canCompareSwings = recentBars.length === 10;
      const micro = microstructure.get(asOf);
      const knownMicro = availableBy(micro?.availableAt, asOf);
      yield {
        version: 1, ticker: dataset.ticker, date: session.date, minute: bar.time, asOf,
        price: bar.close, ema: trend, trueRange, atr14,
        natr14Pct: round4(atr14 === null ? null : atr14 / bar.close * 100),
        rangePct: (bar.high - bar.low) / bar.close * 100,
        relativeVolume: bar.relativeVolume,
        volumeDryUp: bar.relativeVolume === null ? null : bar.relativeVolume <= 0.5,
        vwap: bar.vwap, distanceFromVwapPct: pct(bar.close, bar.vwap),
        higherLow: canCompareSwings ? extrema(newer, 'low', Math.min) > extrema(older, 'low', Math.min) : null,
        lowerHigh: canCompareSwings ? extrema(newer, 'high', Math.max) < extrema(older, 'high', Math.max) : null,
        breakout, failedBreakout: previousHigh === null ? null : failedBreakout, openingGapPct, nr7,
        kospiRelativeStrength60PctPoints: relativeStrength(previous, completedSessions.at(-61), kospi, asOf),
        sectorRelativeStrength60PctPoints: relativeStrength(previous, completedSessions.at(-61), sector, asOf),
        netFlow: knownMicro && Number.isFinite(micro.netFlow) ? micro.netFlow : null,
        orderImbalance: knownMicro && Number.isFinite(micro.orderImbalance) ? micro.orderImbalance : null,
      };
      previousClose = bar.close;
    }
    completedSessions.push(session);
  }
}
