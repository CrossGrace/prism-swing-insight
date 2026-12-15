# API usage S0 contract

S0 freezes the shared contract, synthetic fixture, and contract tests for A
(collection and aggregation) and B (read-only screen). The contract module is
plain ECMAScript: `contract.mjs` imports no Node modules and can be imported as
an ES module in Node or a browser.

## Scope

Count outbound HTTP attempts made by PRISM Swing for OpenAI and Perplexity at
the provider dispatch boundary. The source labels identify the module that
dispatches the HTTP request; an HTTP handler, batch script, wrapper, retry
caller, or UI route passing through that module is not another attempt.

| Provider | Dispatch source labels |
| --- | --- |
| OpenAI | `agent_daily_decisions`, `agent_order_plans`, `agent_policy_reviews`, `market_intelligence_capture`, `point_b_agentic` |
| Perplexity | `market_intelligence_capture`, `collect_market_intelligence`, `swing_v3_market_providers` |

This includes the approved server, script, collection, Point A/Point B, and
Swing V3 routes when they reach these dispatch modules. In particular, Point B
is counted at its outbound dispatch only, and the Swing V3 collection/history
wrappers share `swing_v3_market_providers`. This avoids counting a wrapper and
its transport call twice. Future dispatch modules require a contract change.

The scope excludes Python analysis and MCP/OAuth proxy calls, development-tool
usage, other providers, cache/result reuse, preflight blocks, synthetic
responses, and auth diagnostics. A dashboard must label results as PRISM Swing
app usage; it cannot claim all PRISM or all account usage. No costs, tokens,
request or response content, URL, headers, credentials, model names, user or
account identifiers, error text, or provider request IDs are part of this
contract.

## Attempt record (A's input)

An attempt is one invocation of the provider HTTP transport after local
preflight has passed. Each retry that invokes the transport is a new attempt.
Repeated payloads sent more than once count separately; deduplication is by
`attemptId`, never by payload. A repeated delivery of the exact same attempt
record is idempotent. Reuse of an ID with conflicting immutable fields or two
conflicting terminal outcomes is a data-integrity error and must not be
silently counted as two attempts.

```js
{
  attemptId: "au_0123456789abcdef0123456789abcdef",
  provider: "openai", // "openai" | "perplexity"
  startedAt: "2026-12-14T05:59:59.123Z", // canonical UTC, milliseconds
  outcome: "success", // see outcomes below
  source: "agent_daily_decisions"
}
```

The object has exactly these five fields. `attemptId` is 128 random bits,
lowercase hex with the `au_` prefix. Generate a fresh ID per actual transport
invocation; keep it stable when retrying the persistence of that record. It
contains no provider, source, timestamp, account, or request identity. A
provider request ID is never used as the attempt ID.

Outcomes are `success` for an HTTP 2xx response, `http_failure` for a received
non-2xx response (including 429 and 5xx), `transport_failure` when the
transport rejects or times out, and `unresolved` when an attempt was started
but its final result cannot be established. An `unresolved` record may be
updated to its final outcome under the same ID; it still contributes one
attempt. Never persist an error message to explain the outcome.

Preflight rejection, missing credentials, cache reuse, cancellation before
transport invocation, and synthetic/mock fetchers contribute zero attempts.
An attempt says PRISM invoked the transport; it does not prove the provider
received or processed the request.

For the explicit OpenAI/Perplexity adapter, provider URL, method, headers, body,
and cancellation state are checked before tracking starts. The collector then
creates and fsyncs a small per-attempt intent marker before invoking HTTPS. If
that durable fence cannot be established, the provider request fails closed
and is not sent. This intentionally makes provider availability depend on
writable local telemetry storage when the real adapter is used.

After dispatch, the final outcome is written to SQLite in the background so a
slow or failed outcome write does not delay a successful provider response.
The intent marker is removed only after that write succeeds. If the process
stops mid-request, SQLite rejects the outcome, or marker cleanup cannot be
confirmed, readers see partial coverage and must not present a complete zero.
An intent marker does not prove that a request reached the provider, so a
restart may show a partial day with zero recorded attempts. Such stale markers
remain conservative until storage is repaired and the marker is reviewed; the
tradeoff favors avoiding false complete counts over automatically restoring
availability. Marker names and contents contain only provider/source/date and
a random attempt ID, never credentials or request data.

## Snapshot (A's output and B's input)

The snapshot has exactly these top-level fields:

```js
{
  contract: "api-usage-s0",
  timezone: "Asia/Seoul",
  days: 7,
  asOf: "2026-12-14T06:00:00.000Z",
  daily: [
    {
      date: "2026-12-08",
      openai: {
        attempts: 0,
        succeeded: 0,
        failed: 0,
        unresolved: 0,
        coverage: "complete"
      },
      perplexity: {
        attempts: null,
        succeeded: null,
        failed: null,
        unresolved: null,
        coverage: "missing"
      }
    }
    // Exactly seven consecutive dates, oldest first, through the KST date
    // containing asOf. The fixture contains the complete seven-row example.
  ]
}
```

Each daily row has exactly `date`, `openai`, and `perplexity`. Each provider
metric has exactly `attempts`, `succeeded`, `failed`, `unresolved`, and
`coverage`. `failed` is the combined count of HTTP and transport failures.
For `complete` or `partial`, all four counts are nonnegative safe integers and
`attempts === succeeded + failed + unresolved`. For `missing`, all four counts
are `null`. A verified complete day with no attempts is four zeroes and
`complete`; zero is never a substitute for unknown coverage.

Dates are KST calendar dates, independent of the host timezone. The range is
the KST date containing `asOf` and the six preceding dates, inclusive, in
oldest-first order. Historical dates cover midnight through the next KST
midnight. The current date covers 00:00 KST through `asOf`; `asOf` is a
canonical UTC instant and the response's cutoff. `getApiUsageKstDate` and
`getApiUsageKstWindow` define these conversions.

`complete` means every in-scope dispatch source for that provider has verified
collection coverage over the represented period, with no known gap. `partial`
means some attempts/periods are verified but at least one source or interval
is not. `missing` means no coverage is verified. A may keep per-source coverage
start times and gap intervals in its own storage, but must reduce them to this
provider/day status. Those details are not returned to B. If separate
execution environments cannot be combined, A must report partial or missing
coverage rather than presenting a complete total.

## A and B interfaces

- **A** records one `ApiUsageAttempt` per dispatch, de-duplicates by
  `attemptId`, tracks coverage start/gaps per provider and dispatch source,
  then exposes a read-only snapshot with this exact shape. It can use
  `isApiUsageAttempt` at the input boundary and
  `createUnobservedApiUsageSnapshot(asOf)` as the all-unknown baseline. No
  provider call may be made to produce a snapshot.
- **B** accepts only `ApiUsageSnapshot` values for which
  `assertApiUsageSnapshot` succeeds. It displays non-null counts with their
  coverage status, shows null counts as unaggregated, and treats the latest
  date as current through `asOf`. Rendering or reloading the screen is
  read-only and cannot create attempts.

S0 does not implement A's storage/collector or B's screen, API route, or GUI
integration. It does not modify `gui-next/` or any existing v1 schema.
