/** Synthetic S6 screen fixture. Values are copied from the S6 unit fixture. */

const provenance = (id, evidenceState = 'synthetic') => {
  const missing = evidenceState === 'missing';
  return {
    sourceId: missing ? 'unknown' : 's6-fixture',
    sourceRecordId: missing ? null : `fixture:${id}`,
    origin: evidenceState === 'synthetic' ? 'synthetic_fixture' : 'unknown',
    evidenceState,
    publishedAt: null,
    capturedAt: null,
    availableAt: null,
    asOf: null,
    contentHash: null,
  };
};

export const LIVE_STATUS_SYNTHETIC_QUOTE = Object.freeze({
  symbol: 'SYNTH-KR-001',
  venue: 'SYNTHETIC-KRX',
  currency: 'KRW',
  last: '12345',
  change: '125',
  bids: Object.freeze([Object.freeze({price: '12300', quantity: '7'})]),
  asks: Object.freeze([Object.freeze({price: '12400', quantity: '3'})]),
  exchangeAt: '2026-12-14T09:14:00+09:00',
  receivedAt: '2026-12-14T09:14:00.100+09:00',
  sequence: 1,
  state: 'synthetic',
  provenance: Object.freeze(provenance('SYNTH-KR-001-quote')),
});

/** Return the exact S6 synthetic bar shape used by its screen tests. */
export function createLiveStatusCandleSeries(symbol, timeframe = '1d', {evidenceState = 'synthetic'} = {}) {
  if (typeof symbol !== 'string' || !symbol.startsWith('SYNTH-')) {
    throw new TypeError('S6 fixtures require a synthetic symbol.');
  }
  if (!['1m', '1d', '1w'].includes(timeframe)) {
    throw new TypeError('S6 fixture timeframe must be 1m, 1d, or 1w.');
  }
  const barProvenance = provenance(`${symbol}-${timeframe}-bar`, evidenceState);
  const startAt = timeframe === '1m' ? '2026-12-14T09:14:00+09:00' : '2026-12-14T09:00:00+09:00';
  const endAt = timeframe === '1m' ? '2026-12-14T09:15:00+09:00' : '2026-12-14T15:30:00+09:00';
  return {
    symbol,
    venue: 'SYNTHETIC-KRX',
    timeframe,
    timeZone: 'Asia/Seoul',
    bars: [{
      barId: `${symbol}-${timeframe}-bar`,
      symbol,
      venue: 'SYNTHETIC-KRX',
      timeframe,
      sessionDate: '2026-12-14',
      timeZone: 'Asia/Seoul',
      startAt,
      endAt,
      open: '12300',
      high: '12500',
      low: '12200',
      close: '12345',
      volume: '17',
      volumeState: 'known',
      volumeBasis: 'per_bar',
      completeness: 'complete',
      adjustment: 'raw',
      sourceTime: {
        raw: startAt.slice(11, 19),
        semantics: 'interval_start',
        sourceTimeZone: 'Asia/Seoul',
        sourceField: 's6.fixture',
      },
      provenance: barProvenance,
    }],
    gaps: [],
    provenance: provenance(`${symbol}-${timeframe}-series`, evidenceState),
  };
}
