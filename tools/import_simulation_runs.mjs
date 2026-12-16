import {createHash} from 'node:crypto';
import {providerRuns, providerStatuses} from '../dashboard/swing/policy-lab/v3-runs.mjs';
import {FIELDS, TICKERS} from '../dashboard/swing/policy-lab/replay.mjs';

const invalid = () => new Error('지원하는 시뮬레이션 결과 형식인지, 날짜와 숫자가 올바른지 확인하세요.');
const number = value => {
  const parsed = (typeof value === 'string' && value.trim() !== '') || typeof value === 'number'
    ? Number(value) : NaN;
  if (!Number.isFinite(parsed)) throw invalid();
  return parsed;
};
const date = value => {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)
      || new Date(value).toJSON()?.slice(0, 10) !== value) throw invalid();
  return value;
};
const time = value => {
  const compact = typeof value === 'string' && /^(?:\d{2}:\d{2}(?::\d{2})?|\d{4}|\d{6})$/.test(value)
    ? value.replaceAll(':', '') : '';
  if (/^(?:[01]\d|2[0-3])[0-5]\d(?:[0-5]\d)?$/.test(compact)) return compact.padEnd(6, '0');
  throw invalid();
};
const label = value => typeof value === 'string' ? value.trim().slice(0, 150) : '';
const integer = value => {
  const parsed = number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) throw invalid();
  return parsed;
};
function rows(input, limit, map) {
  if (!Array.isArray(input) || input.length > limit) throw invalid();
  return input.map(map);
}

function parseCsv(text) {
  const records = [];
  let record = [], field = '', quoted = false, closed = false;
  for (let i = 0; i <= text.length; i++) {
    const char = text[i];
    if (quoted) {
      if (char === undefined) throw invalid();
      if (char === '"' && text[i + 1] === '"') {
        field += '"';
        i++;
      } else if (char === '"') {
        quoted = false;
        closed = true;
      } else field += char;
    } else if (char === ',' || char === '\n' || char === '\r' || char === undefined) {
      record.push(field);
      field = '';
      closed = false;
      if (char !== ',') {
        if (char === '\r' && text[i + 1] === '\n') i++;
        if (record.some(value => value.trim())) records.push(record);
        if (records.length > 10_001) throw invalid();
        record = [];
      }
    } else if (char === '"' && !field && !closed) {
      quoted = true;
    } else {
      if (closed || char === '"') throw invalid();
      field += char;
    }
  }
  const [header, ...body] = records;
  if (!header || !body.length || new Set(header).size !== header.length || header.length > 64
      || body.some(row => row.length !== header.length)) throw invalid();
  return {header, body: body.map(row => Object.fromEntries(header.map((key, i) => [key, row[i]])))};
}

function trade(row) {
  const entryDate = date(row.date);
  const exitDate = date(row.exitDate ?? entryDate);
  const entry = time(row.entry);
  const exit = time(row.exit);
  if (entryDate + entry > exitDate + exit) throw invalid();
  const buy = number(row.buy), sell = number(row.sell);
  if (buy <= 0 || sell <= 0) throw invalid();
  return {id: label(String(row.id ?? '')), date: entryDate, exitDate, entry, exit,
    buy, sell, net: number(row.net), reason: label(row.reason),
    ...(row.shares == null ? {} : {shares: integer(row.shares)}),
    ...(row.realizedPnl == null ? {} : {realizedPnl: number(row.realizedPnl)})};
}

function event(row) {
  const price = number(row.price);
  const shares = integer(row.shares);
  if (!['buy', 'sell'].includes(row.side) || price <= 0 || !shares) throw invalid();
  const fields = ['cash', 'sharesHeld', 'stockValue', 'equity', 'realizedPnl', 'fee', 'tax'];
  return {id: label(String(row.id ?? '')), campaignId: label(String(row.campaignId ?? '')),
    date: date(row.date), time: time(row.time), side: row.side, price, shares,
    reason: label(row.reason), strategy: label(row.strategy), lane: label(row.lane), decisionId: label(row.decisionId),
    ...Object.fromEntries(fields.filter(key => row[key] != null).map(key => [key, number(row[key])]))};
}

function buildRun({ticker, name, start, end, policy, metrics, trades, events, count, datasetId, notes, file, provider, orders}) {
  if (!TICKERS.has(ticker) || !label(name) || date(start) > date(end)
      || trades.some(row => row.date < start || row.exitDate > end)
      || events.some(row => row.date < start || row.date > end)) throw invalid();
  const tradeCount = provider && count == null ? null
    : count == null ? trades.length || (events.length ? null : 0) : integer(count);
  const metricFields = ['net', 'liquidatedNet', 'drawdown', 'shares', 'cash', 'stockValue', 'endingEquity',
    'realizedPnl', 'unrealizedPnl', 'netPnl', 'win', 'averageWin', 'averageLoss', 'payoffRatio', 'initialCapital'];
  const policyFields = ['name', 'entryMode', ...FIELDS.map(([field]) => field), 'entryDip', 'stopAnchor', 'addMode', 'signalHoldDays'];
  const importedPolicy = Object.fromEntries(policyFields.filter(key => typeof policy?.[key] === 'string'
    || Number.isFinite(policy?.[key])).map(key => [key, typeof policy[key] === 'string' ? label(policy[key]) : policy[key]]));
  for (const key of ['weights', 'targets', 'strategies']) {
    if (Array.isArray(policy?.[key]) && policy[key].length <= 20) {
      importedPolicy[key] = policy[key].filter(value => Number.isFinite(value) || typeof value === 'string')
        .map(value => typeof value === 'string' ? label(value) : value);
    }
  }
  const cleanMetrics = Object.fromEntries(metricFields.filter(key => metrics[key] != null).map(key => [key, number(metrics[key])]));
  return {
    summary: {ticker, name: label(name), start, end, scope: provider ? 'validation' : 'all', count: tradeCount,
      net: provider ? provider.net : cleanMetrics.net ?? cleanMetrics.liquidatedNet ?? null,
      origin: provider ? 'V3 · ' + providerStatuses[provider.status] : '외부 가져오기'},
    result: {version: 2, policy: importedPolicy, metrics: cleanMetrics, trades, events, series: [],
      datasetId: /^[a-f0-9]{64}$/.test(datasetId ?? '') ? datasetId : null,
      ...(provider ? {provider, orders} : {}),
      historySource: {kind: 'import', notes: [label(file), label(notes)].filter(Boolean).join(' · '), count: tradeCount}},
  };
}

function providerRun({summary, result}) {
  const provider = result?.provider;
  if (!summary || !/^S0[0-6]$/.test(provider?.id ?? '') || !Object.hasOwn(providerStatuses, provider.status)
      || typeof provider.hasLedger !== 'boolean') throw invalid();
  const optional = value => value == null ? null : number(value);
  const evidence = row => ({id: label(row.id), source: label(row.source), series: label(row.series),
    availableAt: label(row.availableAt), value: typeof row.value === 'string' ? label(row.value) : optional(row.value)});
  const decisions = rows(provider.decisions, 4096, row => ({
    id: label(row.id), role: label(row.role), model: label(row.model), completedAt: label(row.completedAt),
    status: label(row.status), action: label(row.action), applied: row.applied === true,
    apiCostKrw: optional(row.apiCostKrw), evidence: rows(row.evidence, 12, evidence),
  }));
  // Older V3 exports filled both missing arrays with []. Only populated rows prove presence there.
  const trades = rows(result.trades ?? [], 10000, trade);
  const events = rows(result.events ?? [], 10000, event);
  const orders = result.orders == null ? undefined : rows(result.orders, 10000, row => ({
    date: date(row.date), time: row.time ? time(row.time) : null, stage: integer(row.stage),
    limit: number(row.limit), status: label(row.status), fillTime: row.fillTime ? time(row.fillTime) : null,
    decisionId: label(row.decisionId), priceDecisionId: label(row.priceDecisionId),
    pauseDecisionIds: rows(row.pauseDecisionIds ?? [], 4096, label), pausedBy: label(row.pausedBy),
    pausedTouches: optional(row.pausedTouches), reductionPct: optional(row.reductionPct),
  }));
  return {ticker: summary.ticker, name: summary.name, start: summary.start, end: summary.end,
    count: summary.count, policy: result.policy, metrics: result.metrics ?? {}, orders,
    trades, events,
    provider: {id: provider.id, status: provider.status, hasLedger: provider.hasLedger, decisions,
      hasTrades: trades.length > 0 || (provider.hasTrades === true && Array.isArray(result.trades)),
      hasEvents: events.length > 0 || (provider.hasEvents === true && Array.isArray(result.events)),
      net: optional(provider.net), apiCostKrw: optional(provider.apiCostKrw),
      coverage: optional(provider.coverage), observations: optional(provider.observations)}};
}

function fromJson(source) {
  if (!source || typeof source !== 'object') throw invalid();
  if (source.schema === 'prism-provider-runs-v1') return rows(source.runs, 7, providerRun);
  if (source.schema === 'prism-swing-v3' && Array.isArray(source.windows?.validation?.period)
      && Array.isArray(source.providers?.rows) && source.providers.rows.length <= 7) {
    return providerRuns(source.ticker, source.windows.validation.period, source.providers.rows).map(providerRun);
  }
  if (source.summary && source.result?.version === 2) {
    const {summary, result} = source;
    return [{ticker: summary.ticker, name: summary.name, start: summary.start, end: summary.end,
      policy: result.policy, metrics: result.metrics ?? {}, datasetId: result.datasetId,
      trades: rows(result.trades ?? [], 10_000, trade), events: rows(result.events ?? [], 10_000, event),
      count: summary.count}];
  }
  if (Array.isArray(source.runs)) {
    return rows(source.runs, 216, row => {
      const {policy, initialCapital = source.initialCapital} = row;
      if (!label(policy?.name)) throw invalid();
      const slip = policy.slip;
      const mode = policy?.entryMode ?? (policy?.firstRetest === true ? 'retest' : policy?.id === 'daily-cap' ? 'breakout' : undefined);
      return {ticker: source.ticker, name: label(policy?.name) + (slip == null ? '' : ' · ' + number(slip) + 'bp'),
        start: source.startDate, end: source.lastInputDate, datasetId: source.datasetId,
        policy: {...policy, entryMode: mode}, metrics: {...row, initialCapital},
        trades: rows(row.trades ?? [], 10_000, trade), events: rows(row.events ?? [], 10_000, event)};
    });
  }
  if (source.version === 1 && Array.isArray(source.testing) && Array.isArray(source.baseline)
      && (source.candidate === null || Array.isArray(source.candidate))) {
    return [[source.baseline, null], [source.candidate ?? [], source.selected]].flatMap(([scenarios, policy]) =>
      rows(scenarios, 20, row => {
        const slip = number(row.slip);
        const delay = integer(row.delay ?? 0);
        const detail = policy && !delay && Array.isArray(source.detail) ? source.detail.find(item => item.slip === slip) : null;
        return {ticker: source.ticker, name: (policy ? 'OCI 튜닝 후보' : 'OCI 기존 분할매수') + ' · ' + slip + 'bp'
          + (delay ? ' · ' + delay + '분 지연' : ''), start: source.testing[0], end: source.testing[1],
          policy: {...policy, slip}, datasetId: source.datasetSha256, metrics: {liquidatedNet: row.liquidatedNet, drawdown: row.drawdown,
            averageWin: row.averageWin, averageLoss: row.averageLoss, payoffRatio: row.payoffRatio,
            win: row.winRate, initialCapital: source.initialCapital, endingEquity: row.netLiquidationValue,
            cash: detail?.uninvestedCash, shares: detail?.sharesAtEnd},
          count: integer(row.completed), events: [], trades: rows(detail?.trades ?? [], 10_000, (item, i) =>
            trade({...item, realizedPnl: detail.completedCampaignPnlKrw?.[i]}))};
      }));
  }
  throw invalid();
}

function fromCsv(text, ticker) {
  const {header, body} = parseCsv(text);
  const has = (...columns) => columns.every(column => header.includes(column));
  if (has('시작일', '종료일', '슬리피지(bp)', '최초 자금 기준 첫 주문 한도(원)', '완료 거래', '비용 후 수익률(%)')) {
    return rows(body, 216, row => {
      const count = integer(row['완료 거래']);
      return {ticker, name: '첫 주문 ' + number(row['최초 자금 기준 첫 주문 한도(원)']).toLocaleString('ko-KR')
          + '원 · ' + number(row['슬리피지(bp)']) + 'bp', start: row['시작일'], end: row['종료일'],
        policy: {firstEntryKrw: number(row['최초 자금 기준 첫 주문 한도(원)']), slip: number(row['슬리피지(bp)'])},
        count, trades: [], events: [], metrics: {liquidatedNet: row['비용 후 수익률(%)'],
          netPnl: row['비용 후 손익(원)'] || null, drawdown: row['최대 낙폭(%)'] || null, win: count ? number(row['이긴 거래']) / count * 100 : null,
          averageWin: row['평균 이익률(%)'] || null, averageLoss: row['평균 손실률(%)'] || null,
          payoffRatio: row['손익비'] || null}};
    });
  }

  const fills = has('정책', '거래일', '체결시각(KST)', '거래번호', '구분', '수량(주)', '체결가(원)');
  const campaigns = has('전략', '슬리피지(bp)', '매수일', '매수 시각(KST)', '평균 매수가(원)', '최종 청산일',
    '최종 청산 시각(KST)', '평균 매도가(원)', '총 매수 수량(주)', '비용 후 거래수익률(%)');
  if (!fills && !campaigns) throw invalid();
  const groups = new Map();
  for (const row of body) {
    const name = fills ? label(row['정책']) : label(row['전략']) + ' · ' + number(row['슬리피지(bp)']) + 'bp';
    if (!label(fills ? row['정책'] : row['전략'])) throw invalid();
    const group = groups.get(name) ?? {ticker, name, trades: [], events: [],
      policy: fills ? {} : {slip: number(row['슬리피지(bp)'])}};
    if (fills) {
      group.events.push(event({id: group.events.length + 1, campaignId: row['거래번호'],
        date: row['거래일'], time: row['체결시각(KST)'], side: {매수: 'buy', 매도: 'sell'}[row['구분']],
        strategy: row['신호'], reason: row['사유'], price: row['체결가(원)'], shares: row['수량(주)'],
        cash: row['잔여현금(원)'] || null, sharesHeld: row['합산보유(주)'] || null,
        fee: row['수수료(원)'] || null, tax: row['세금(원)'] || null, realizedPnl: row['체결실현손익(원)'] || null}));
    } else {
      group.trades.push(trade({id: group.trades.length + 1, date: row['매수일'], entry: row['매수 시각(KST)'],
        exitDate: row['최종 청산일'], exit: row['최종 청산 시각(KST)'], buy: row['평균 매수가(원)'],
        sell: row['평균 매도가(원)'], shares: row['총 매수 수량(주)'], net: row['비용 후 거래수익률(%)'],
        realizedPnl: row['비용 후 실현손익(원)'] || null, reason: row['최종 청산 사유']}));
    }
    groups.set(name, group);
  }
  return [...groups.values()].map(group => {
    group.events.sort((a, b) => (a.date + a.time).localeCompare(b.date + b.time));
    const dates = [...group.events.map(row => row.date), ...group.trades.flatMap(row => [row.date, row.exitDate])].sort();
    const pnl = [...group.events, ...group.trades].map(row => row.realizedPnl);
    const positions = new Map();
    for (const item of group.events) {
      if (!item.campaignId) throw invalid();
      const balance = (positions.get(item.campaignId) ?? 0) + (item.side === 'buy' ? item.shares : -item.shares);
      if (balance < 0) throw invalid();
      positions.set(item.campaignId, balance);
    }
    const lastFill = group.events.at(-1);
    return {...group, start: dates[0], end: dates.at(-1),
      count: fills ? [...positions.values()].filter(shares => shares === 0).length : group.trades.length,
      notes: 'CSV에 기록된 최초~최종 거래일',
      metrics: {cash: lastFill?.cash, shares: lastFill?.sharesHeld,
        realizedPnl: pnl.every(Number.isFinite) ? pnl.reduce((sum, value) => sum + value, 0) : null}};
  });
}

export function importSimulationRuns(input, owner) {
  const {file, content, ticker} = input ?? {};
  if (typeof file !== 'string' || !/\.(?:csv|json)$/i.test(file)
      || typeof content !== 'string' || Buffer.byteLength(content) > 2_000_000) throw invalid();
  const text = content.replace(/^\uFEFF/, '').replaceAll('\r\n', '\n').trim();
  const extension = file.split('.').at(-1).toLowerCase();
  const raw = extension === 'json' ? fromJson(JSON.parse(text)) : extension === 'csv' ? fromCsv(text, ticker) : [];
  if (!raw.length || raw.length > 216) throw invalid();
  const digest = createHash('sha256').update(JSON.stringify([owner, raw[0].ticker, extension, text])).digest('hex');
  return raw.map((run, index) => {
    const bytes = createHash('sha256').update(digest + ':' + index).digest();
    bytes[6] = (bytes[6] & 0x0f) | 0x80;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const id = [bytes.subarray(0, 4), bytes.subarray(4, 6), bytes.subarray(6, 8),
      bytes.subarray(8, 10), bytes.subarray(10, 16)].map(part => part.toString('hex')).join('-');
    return {id, owner_id: owner, ...buildRun({...run, file})};
  });
}
