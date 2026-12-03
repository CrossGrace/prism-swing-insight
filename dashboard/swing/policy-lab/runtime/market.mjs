import {TICKERS} from './contracts.mjs';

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

export function continuousSessionBounds(rawBars) {
  const match = /^([01]\d)(?:00|01)00$/.exec(rawBars[0]?.[0] ?? '');
  const first = match ? Number(match[1]) * 60 : null;
  if (first !== 540 && first !== 600) return null;
  // KRX late-open days can keep the normal close or shift the full session.
  for (const last of first === 600 ? [979, 919] : [919]) {
    if (rawBars.some(row => row[0] === String(Math.floor(last / 60)) + '1900')) {
      return {first, last};
    }
  }
  return null;
}

/** Prepare completed one-minute MarketSnapshots in chronological order. */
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
      date, bars, complete: continuousSessionBounds(rawBars) !== null,
      priorCompleteClose: priorDay?.complete ? priorDay.close : null,
      sessionStartMinute: Number(rawBars[0][0].slice(0, 2)) * 60 + Number(rawBars[0][0].slice(2, 4)),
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
