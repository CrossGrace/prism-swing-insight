export const FIELDS = [
  ['dip', '3분 하락폭 (%)', 0.01, 99, 0.01],
  ['rsi', 'RSI 상한', 1, 99, 0.1],
  ['hold', '최대 보유 (분)', 1, 390, 1],
  ['stop', '손절 (%)', 0.01, 99, 0.01],
  ['take', '익절 (%)', 0.01, 99, 0.01],
  ['fee', '편도 수수료 (bp)', 0, 999, 0.1],
  ['tax', '매도세 (bp)', 0, 999, 0.1],
  ['slip', '편도 슬리피지 (bp)', 0, 999, 0.1],
];

export const BASELINE = {
  id: 'baseline', name: '기존 5분 정책', dip: 0.2, rsi: 50, hold: 5, stop: 3,
  take: 5, fee: 10, tax: 20, slip: 10,
};

export const TICKERS = new Map([['010060', 'OCI홀딩스'], ['010120', 'LS ELECTRIC']]);
export const MAX_DATASET_BYTES = 4_000_000;

export function validatePolicy(policy) {
  if (typeof policy.name !== 'string' || !policy.name.trim() || policy.name.length > 56) {
    throw new Error('정책 이름을 1~56자로 입력하세요.');
  }
  for (const [key, label, min, max] of FIELDS) {
    const value = policy[key];
    if (!Number.isFinite(value) || value < min || value > max || (key === 'hold' && !Number.isInteger(value))) {
      throw new Error(label + ' 입력 범위를 확인하세요.');
    }
  }
  return policy;
}

function validDate(day) {
  return typeof day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(day)
    && !Number.isNaN(Date.parse(day)) && new Date(day).toISOString().slice(0, 10) === day;
}

function prepareSession(date, bars) {
  if (!Array.isArray(bars) || !bars.length || bars.length > 390) throw new Error(date + ' 분봉 수를 확인하세요.');
  const result = [];
  let last = '';
  let gain = 0;
  let loss = 0;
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
    result.push({
      time, minute, open, high, low, close,
      dip: reversal ? (1 - close / result[i - 3].close) * 100 : 0,
      rsi: !loss ? (gain ? 100 : 50) : 100 - 100 / (1 + gain / loss),
    });
  }
  if (!result.length) throw new Error(date + '에 거래량이 있는 분봉이 없습니다.');
  return result;
}

export function prepareReplay(source) {
  if (source?.version !== 1 || !TICKERS.has(source.ticker) || !validDate(source.validationStart)
      || !Array.isArray(source.sessions) || source.sessions.length < 2 || source.sessions.length > 150) {
    throw new Error('OCI홀딩스 또는 LS ELECTRIC의 1분봉 재생용 JSON 파일을 선택하세요.');
  }
  let previous = '';
  let barCount = 0;
  const sessions = source.sessions.map((session) => {
    if (!Array.isArray(session) || session.length !== 2) throw new Error('거래일 형식이 다릅니다.');
    const [date, bars] = session;
    if (!validDate(date) || date <= previous) throw new Error('거래일을 중복 없이 시간순으로 입력하세요.');
    previous = date;
    const prepared = prepareSession(date, bars);
    barCount += bars.length;
    return {date, bars: prepared};
  });
  const split = sessions.findIndex(({date}) => date >= source.validationStart);
  if (split < 1) throw new Error('탐색과 후반 구간 양쪽에 거래일이 필요합니다.');
  return {search: sessions.slice(0, split), validation: sessions.slice(split), barCount};
}

// Matches the intraday ordering in swing_insight.minute_simulator.replay_minutes.
function exitFill(bar, position, policy, last) {
  if (bar.minute - position.minute >= policy.hold) return [bar.open, 'MINUTE_TIME_EXIT'];
  const {stop, take} = position;
  if (bar.open <= stop) return [bar.open, 'STOP_GAP'];
  if (bar.open >= take) return [take, 'TAKE_GAP_CAPPED'];
  if (bar.low <= stop) return [stop, bar.high >= take ? 'STOP_FIRST_OR_COLLISION' : 'STOP'];
  if (bar.high >= take) return [take, 'TAKE'];
  return last ? [bar.close, 'SESSION_END_EXIT'] : null;
}

export function replay(sessions, policy) {
  validatePolicy(policy);
  const fee = policy.fee / 10_000, tax = policy.tax / 10_000, slip = policy.slip / 10_000;
  const trades = [];
  let equity = 1, peak = 1, drawdown = 0, wins = 0;
  for (const {date, bars} of sessions) {
    let pending = false;
    let position = null;
    for (const [i, bar] of bars.entries()) {
      const last = i === bars.length - 1;
      if (pending) {
        const price = bar.open * (1 + slip);
        position = {time: bar.time, minute: bar.minute, price,
          stop: price * (1 - policy.stop / 100), take: price * (1 + policy.take / 100)};
        pending = false;
      }
      if (position) {
        const fill = exitFill(bar, position, policy, last);
        if (fill) {
          const [exitPrice, reason] = fill;
          const sell = exitPrice * (1 - slip);
          const net = (sell * (1 - fee - tax) / (position.price * (1 + fee)) - 1) * 100;
          trades.push({date, entry: position.time, buy: position.price, exit: bar.time, sell, net, reason});
          equity *= 1 + net / 100;
          peak = Math.max(peak, equity);
          drawdown = Math.max(drawdown, 1 - equity / peak);
          wins += Number(net > 0);
          position = null;
        }
        continue;
      }
      pending = !last && bar.dip >= policy.dip && bar.rsi <= policy.rsi;
    }
  }
  return {
    trades, sessions: new Set(trades.map(trade => trade.date)).size,
    net: (equity - 1) * 100, drawdown: drawdown * 100,
    win: trades.length ? wins / trades.length * 100 : null,
  };
}
