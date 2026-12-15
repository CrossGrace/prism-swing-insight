/** Synthetic S0 fixture only. These IDs and outcomes are not production data. */

function freezeDeep(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) freezeDeep(child);
    Object.freeze(value);
  }
  return value;
}

export const API_USAGE_SYNTHETIC_FIXTURE = freezeDeep({
  asOf: "2026-12-14T06:00:00.000Z",
  receivedAttempts: [
    {attemptId: "au_00000000000000000000000000000001", provider: "openai", startedAt: "2026-12-07T16:00:00.000Z", outcome: "success", source: "agent_daily_decisions"},
    {attemptId: "au_00000000000000000000000000000002", provider: "perplexity", startedAt: "2026-12-07T16:10:00.000Z", outcome: "http_failure", source: "market_intelligence_capture"},
    {attemptId: "au_00000000000000000000000000000003", provider: "openai", startedAt: "2026-12-08T16:00:00.000Z", outcome: "http_failure", source: "agent_order_plans"},
    {attemptId: "au_00000000000000000000000000000003", provider: "openai", startedAt: "2026-12-08T16:00:00.000Z", outcome: "http_failure", source: "agent_order_plans"},
    {attemptId: "au_00000000000000000000000000000004", provider: "openai", startedAt: "2026-12-08T16:00:02.000Z", outcome: "success", source: "agent_order_plans"},
    {attemptId: "au_00000000000000000000000000000005", provider: "perplexity", startedAt: "2026-12-09T16:00:00.000Z", outcome: "success", source: "market_intelligence_capture"},
    {attemptId: "au_00000000000000000000000000000006", provider: "perplexity", startedAt: "2026-12-09T16:01:00.000Z", outcome: "success", source: "collect_market_intelligence"},
    {attemptId: "au_00000000000000000000000000000007", provider: "perplexity", startedAt: "2026-12-11T16:00:00.000Z", outcome: "transport_failure", source: "swing_v3_market_providers"},
    {attemptId: "au_00000000000000000000000000000008", provider: "openai", startedAt: "2026-12-12T16:00:00.000Z", outcome: "success", source: "agent_policy_reviews"},
    {attemptId: "au_00000000000000000000000000000009", provider: "openai", startedAt: "2026-12-13T15:00:00.000Z", outcome: "success", source: "point_b_agentic"},
    {attemptId: "au_0000000000000000000000000000000a", provider: "openai", startedAt: "2026-12-13T15:01:00.000Z", outcome: "unresolved", source: "point_b_agentic"},
    {attemptId: "au_0000000000000000000000000000000b", provider: "perplexity", startedAt: "2026-12-13T15:02:00.000Z", outcome: "success", source: "market_intelligence_capture"},
  ],
  expectedSnapshot: {
    contract: "api-usage-s0",
    timezone: "Asia/Seoul",
    days: 7,
    asOf: "2026-12-14T06:00:00.000Z",
    daily: [
      {
        date: "2026-12-08",
        openai: {attempts: 1, succeeded: 1, failed: 0, unresolved: 0, coverage: "complete"},
        perplexity: {attempts: 1, succeeded: 0, failed: 1, unresolved: 0, coverage: "complete"},
      },
      {
        date: "2026-12-09",
        openai: {attempts: 2, succeeded: 1, failed: 1, unresolved: 0, coverage: "partial"},
        perplexity: {attempts: null, succeeded: null, failed: null, unresolved: null, coverage: "missing"},
      },
      {
        date: "2026-12-10",
        openai: {attempts: 0, succeeded: 0, failed: 0, unresolved: 0, coverage: "complete"},
        perplexity: {attempts: 2, succeeded: 2, failed: 0, unresolved: 0, coverage: "complete"},
      },
      {
        date: "2026-12-11",
        openai: {attempts: null, succeeded: null, failed: null, unresolved: null, coverage: "missing"},
        perplexity: {attempts: null, succeeded: null, failed: null, unresolved: null, coverage: "missing"},
      },
      {
        date: "2026-12-12",
        openai: {attempts: 0, succeeded: 0, failed: 0, unresolved: 0, coverage: "complete"},
        perplexity: {attempts: 1, succeeded: 0, failed: 1, unresolved: 0, coverage: "partial"},
      },
      {
        date: "2026-12-13",
        openai: {attempts: 1, succeeded: 1, failed: 0, unresolved: 0, coverage: "partial"},
        perplexity: {attempts: 0, succeeded: 0, failed: 0, unresolved: 0, coverage: "complete"},
      },
      {
        date: "2026-12-14",
        openai: {attempts: 2, succeeded: 1, failed: 0, unresolved: 1, coverage: "complete"},
        perplexity: {attempts: 1, succeeded: 1, failed: 0, unresolved: 0, coverage: "complete"},
      },
    ],
  },
});
