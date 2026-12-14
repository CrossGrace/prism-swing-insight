// Synthetic-only limits for local GUI staging. These values are not KIS limits.
export const SYNTHETIC_QUOTE_LIMITS = Object.freeze({
  maxActiveSubscriptions: 2,
  maxRows: 4,
  maxDateRangeDays: 10,
  maxRestRequests: 2,
  restWindowMs: 1_000,
  maxBufferedEvents: 32,
  reconnect: Object.freeze({maxAttempts: 2, baseDelayMs: 100, maxDelayMs: 400, jitterRatio: 0.25}),
});
