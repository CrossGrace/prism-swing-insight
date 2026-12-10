function receipt(side, order) {
  return {
    functionName: side,
    requestId: order.requestId,
    idempotencyKey: order.idempotencyKey,
    status: 'accepted',
    mode: 'mock',
  };
}

// These functions share the buy/sell call shape planned for a future broker adapter.
// They deliberately perform no network access and can never submit a securities order.
export const mockTradingApi = Object.freeze({
  buy: order => receipt('buy', order),
  sell: order => receipt('sell', order),
});

export function callMockTradingApi(events, runId, ticker, api = mockTradingApi) {
  if (!Array.isArray(events) || typeof runId !== 'string' || !runId) {
    throw new TypeError('Mock trading calls need an event list and run id.');
  }
  const receipts = [];
  for (const [index, event] of events.entries()) {
    if (event.side !== 'buy' && event.side !== 'sell') continue;
    const stableIntent = [ticker, event.date, event.time, event.side, event.campaignId,
      event.reason, event.price, event.shares].join(':');
    const call = api[event.side];
    if (typeof call !== 'function') throw new Error('Mock trading API is missing ' + event.side + '().');
    receipts.push(call({
      requestId: runId + ':' + (event.id ?? index + 1),
      // Keep the same intent key when the full history is replayed with a new run id.
      idempotencyKey: 'prism:' + stableIntent,
      ticker,
      date: event.date,
      time: event.time,
      price: event.price,
      shares: event.shares,
      amount: event.amount,
      reason: event.reason,
    }));
  }
  return receipts;
}
