# PRISM GUI API v1

Status: S0 handoff contract. The loopback server implements only the synthetic fixture surface. Future screen endpoints below are defined for S1–S9; a real-source adapter is not implemented by S0.

## Version and response envelope

Base path: `/api/gui/v1`. Breaking changes use `/api/gui/v2`. V1 additions must be optional and additive; consumers must preserve unfamiliar evidence fields and must not infer values from their absence.

Every JSON response uses:

```json
{
  "contractVersion": "prism-gui-v1",
  "resource": "candles",
  "data": {},
  "meta": {
    "sourceState": "synthetic",
    "readOnly": true,
    "asOf": null
  }
}
```

Errors use the same version and an `error` object with a stable `code`, short message, and `retryable` boolean. Missing data is represented as `null` plus an explicit state; it is never converted to zero, an empty success, a nearby bar, or a fabricated reason.

## Read-only routes

All routes are `GET` only. Query keys, date windows, row counts, IDs, and payload sizes are bounded by `adapter-allowlist.v1.json`. There is no caller-supplied URL, table name, file path, SQL, or arbitrary endpoint. `POST`, `PATCH`, `PUT`, and `DELETE` return `405`.

| Route | Data | Consumers |
|---|---|---|
| `GET /manifest` | Version, supported resource names, and five planned tab IDs | S1–S9 |
| `GET /watchlist` | Watchlist symbols and venues; no account holdings | S1, S6 |
| `GET /candles?symbol&venue&timeframe&from&to` | OHLCV bars, explicit gaps, time-zone and provenance | S1, S2, S5, S6 |
| `GET /runs?symbol&from&to&limit&cursor` | Bounded simulation-run summaries | S5, S7 |
| `GET /runs/{runId}` | One saved run and its recorded event ledger | S5, S7 |
| `GET /agent-decisions?runId` | Existing decision rows, evidence, and recorded changes | S5, S7 |
| `GET /agent-order-plans?runId` | Existing order-plan rows and their recorded baseline/adjusted values | S5, S7, S8 |
| `GET /point-b-replays/{resultId}` | One stored Point B result with its existing eligibility state | S5, S7 |
| `GET /market-intelligence?symbol&asOf` | Reports, archive, macro records, availability and source times | S7, S9 |
| `GET /quotes?symbol` | Fixture or approved read-only market quote and feed state | S1, S4, S6 |

The current staging server serves these resource shapes from the bundled synthetic fixture. It does not call or proxy the current `/api/*` handlers. A later adapter must use the exact source binding and bounds in the allowlist, apply the normalizers, then validate the normalized response before returning it.

## Stable routing state

Tab IDs are `live-status`, `live-policy`, `paper-policy`, `market-intelligence`, and `agentic-decision`. Route state may retain a `policy`, `runs`, or `research` subview, symbol, policy version, run ID, KRX session date, timeframe, and selected event ID. Legacy hash aliases resolve as follows and do not grant access to a source route:

| Existing hash | V1 route |
|---|---|
| `#dashboard` | `live-status` |
| `#applied` | `live-policy` |
| `#editor` | `paper-policy` / `policy` |
| `#simulation`, `#results`, `#paper-trading` | `paper-policy` / `runs` |
| `#research` | `paper-policy` / `research` |
| `#market-intelligence` | `market-intelligence` |
| `#agentic-decision` | `agentic-decision` |

A selected trade is keyed by `eventId`; timestamp and price are never identity keys.

## Read-only adapter boundary

An adapter operation has a compile-time ID from the allowlist, `method: "GET"`, validated query parameters, and fixed source path. The adapter has no write method and receives no arbitrary transport URL. A future source response is not evidence of read-only behavior just because its HTTP method is GET: several current handlers initialize local stores or contact Supabase. S3 must therefore use an explicitly approved read-only source boundary and must not call the existing dashboard entrypoint or staging server.

No adapter in S0 has credentials, account scope, broker scope, database access, external network access, or order capability.
