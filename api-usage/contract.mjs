/**
 * Browser- and Node-compatible shared contract for S0 API usage work.
 * This module intentionally has no Node imports or runtime dependencies.
 */

export const API_USAGE_CONTRACT_VERSION = "api-usage-s0";
export const API_USAGE_TIME_ZONE = "Asia/Seoul";
export const API_USAGE_WINDOW_DAYS = 7;

export const API_USAGE_PROVIDERS = Object.freeze(["openai", "perplexity"]);
export const API_USAGE_OUTCOMES = Object.freeze([
  "success",
  "http_failure",
  "transport_failure",
  "unresolved",
]);
export const API_USAGE_COVERAGE_STATES = Object.freeze([
  "complete",
  "partial",
  "missing",
]);

/**
 * `source` names the module at the outbound HTTP dispatch boundary. Callers
 * and wrappers that pass through one of these modules do not create another
 * source or another attempt.
 */
export const API_USAGE_SOURCES_BY_PROVIDER = Object.freeze({
  openai: Object.freeze([
    "agent_daily_decisions",
    "agent_order_plans",
    "agent_policy_reviews",
    "market_intelligence_capture",
    "point_b_agentic",
  ]),
  perplexity: Object.freeze([
    "market_intelligence_capture",
    "collect_market_intelligence",
    "swing_v3_market_providers",
  ]),
});

export const API_USAGE_ATTEMPT_ID_PATTERN = /^au_[0-9a-f]{32}$/;

const ATTEMPT_KEYS = Object.freeze([
  "attemptId",
  "provider",
  "startedAt",
  "outcome",
  "source",
]);
const SNAPSHOT_KEYS = Object.freeze([
  "contract",
  "timezone",
  "days",
  "asOf",
  "daily",
]);
const DAILY_KEYS = Object.freeze(["date", "openai", "perplexity"]);
const METRIC_KEYS = Object.freeze([
  "attempts",
  "succeeded",
  "failed",
  "unresolved",
  "coverage",
]);

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasExactKeys(value, keys) {
  if (!isObject(value)) return false;
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  return actual.length === expected.length && actual.every((key, index) => key === expected[index]);
}

function isCanonicalUtcInstant(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) {
    return false;
  }
  const milliseconds = Date.parse(value);
  return Number.isFinite(milliseconds) && new Date(milliseconds).toISOString() === value;
}

function parseInstant(value) {
  if (value instanceof Date) {
    const milliseconds = value.getTime();
    return Number.isFinite(milliseconds) ? new Date(milliseconds) : null;
  }
  if (typeof value !== "string" || !/(?:Z|[+-]\d{2}:\d{2})$/i.test(value)) return null;
  const milliseconds = Date.parse(value);
  return Number.isFinite(milliseconds) ? new Date(milliseconds) : null;
}

function kstDateParts(instant) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: API_USAGE_TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(instant);
  const values = Object.fromEntries(parts.map(({type, value}) => [type, value]));
  return {year: Number(values.year), month: Number(values.month), day: Number(values.day)};
}

function formatDate(year, month, day) {
  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

function isCalendarDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const milliseconds = Date.parse(`${value}T00:00:00.000Z`);
  return Number.isFinite(milliseconds) && new Date(milliseconds).toISOString().slice(0, 10) === value;
}

/** Return the ISO KST calendar date for a Date or an ISO instant with offset. */
export function getApiUsageKstDate(value) {
  const instant = parseInstant(value);
  if (!instant) throw new TypeError("Expected a valid Date or ISO instant with timezone.");
  const {year, month, day} = kstDateParts(instant);
  return formatDate(year, month, day);
}

/**
 * Return the inclusive seven-date window, oldest first, for an instant.
 * The final date is the KST date containing `asOf`; its counts are through
 * `asOf`, while earlier dates cover the full KST calendar day.
 */
export function getApiUsageKstWindow(asOf = new Date()) {
  const instant = parseInstant(asOf);
  if (!instant) throw new TypeError("Expected a valid Date or ISO instant with timezone.");
  const endDate = getApiUsageKstDate(instant);
  const [year, month, day] = endDate.split("-").map(Number);
  const endMidnight = Date.UTC(year, month - 1, day);
  const dates = Array.from({length: API_USAGE_WINDOW_DAYS}, (_, index) =>
    new Date(endMidnight - (API_USAGE_WINDOW_DAYS - index - 1) * 86_400_000)
      .toISOString()
      .slice(0, 10));
  return Object.freeze({
    timezone: API_USAGE_TIME_ZONE,
    days: API_USAGE_WINDOW_DAYS,
    asOf: instant.toISOString(),
    startDate: dates[0],
    endDate,
    dates: Object.freeze(dates),
  });
}

export function isApiUsageAttemptId(value) {
  return typeof value === "string" && API_USAGE_ATTEMPT_ID_PATTERN.test(value);
}

/** A finalized or unresolved per-dispatch record. Extra fields are rejected. */
export function isApiUsageAttempt(value) {
  if (!hasExactKeys(value, ATTEMPT_KEYS)) return false;
  if (!isApiUsageAttemptId(value.attemptId)) return false;
  if (!API_USAGE_PROVIDERS.includes(value.provider)) return false;
  if (!isCanonicalUtcInstant(value.startedAt)) return false;
  if (!API_USAGE_OUTCOMES.includes(value.outcome)) return false;
  return API_USAGE_SOURCES_BY_PROVIDER[value.provider].includes(value.source);
}

function isUsageMetric(value) {
  if (!hasExactKeys(value, METRIC_KEYS)) return false;
  if (!API_USAGE_COVERAGE_STATES.includes(value.coverage)) return false;
  const countKeys = ["attempts", "succeeded", "failed", "unresolved"];
  if (value.coverage === "missing") return countKeys.every((key) => value[key] === null);
  if (!countKeys.every((key) => Number.isSafeInteger(value[key]) && value[key] >= 0)) return false;
  return value.attempts === value.succeeded + value.failed + value.unresolved;
}

/** Validate the exact seven-day, aggregate-only payload consumed by B. */
export function isApiUsageSnapshot(value) {
  if (!hasExactKeys(value, SNAPSHOT_KEYS)) return false;
  if (value.contract !== API_USAGE_CONTRACT_VERSION) return false;
  if (value.timezone !== API_USAGE_TIME_ZONE || value.days !== API_USAGE_WINDOW_DAYS) return false;
  if (!isCanonicalUtcInstant(value.asOf) || !Array.isArray(value.daily)) return false;
  const expectedDates = getApiUsageKstWindow(value.asOf).dates;
  if (value.daily.length !== API_USAGE_WINDOW_DAYS) return false;
  return value.daily.every((day, index) =>
    hasExactKeys(day, DAILY_KEYS)
    && isCalendarDate(day.date)
    && day.date === expectedDates[index]
    && isUsageMetric(day.openai)
    && isUsageMetric(day.perplexity));
}

/** Throw a payload-free error when the value does not satisfy the contract. */
export function assertApiUsageSnapshot(value) {
  if (!isApiUsageSnapshot(value)) throw new TypeError("Invalid API usage snapshot contract.");
  return value;
}

/**
 * Build a valid baseline when there is no verified coverage. Null means
 * unknown; it must not be turned into a zero-count day.
 */
export function createUnobservedApiUsageSnapshot(asOf = new Date()) {
  const window = getApiUsageKstWindow(asOf);
  const missingMetric = () => ({
    attempts: null,
    succeeded: null,
    failed: null,
    unresolved: null,
    coverage: "missing",
  });
  return {
    contract: API_USAGE_CONTRACT_VERSION,
    timezone: API_USAGE_TIME_ZONE,
    days: API_USAGE_WINDOW_DAYS,
    asOf: window.asOf,
    daily: window.dates.map((date) => ({
      date,
      openai: missingMetric(),
      perplexity: missingMetric(),
    })),
  };
}
