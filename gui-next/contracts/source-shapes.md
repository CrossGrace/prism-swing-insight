# Existing source shapes inspected for S0

These notes describe static code shapes at the S0 base SHA `d1e96800898d8b8884c038520f89d74e382c9946`. They are compatibility inputs, not proof that a historical value is correct. S0 does not call these handlers or read their stores.

| Source | Current shape observed | S0 mapping/limit |
|---|---|---|
| `simulation-runs` | GET list returns `{items:[{id,created_at,summary,favorite_at}],next}`; detail returns `{id,created_at,summary,result}`. `result.version` is `2`; result may contain `policy`, `datasetId`, `metrics`, `trades`, `events`, `orders`, `series`, `agentComparison`, `orderPlanComparison`, evidence, and mock execution audit. Existing route also has write methods. | Future adapter selects only GET; detail and list stay separate. Run `events` keep unique event/fill identity. `series` and trades remain opaque until normalized and validated. Mock execution must remain explicitly simulated. |
| `minute-dataset` | GET returns the stored replay dataset `{version:1,ticker,validationStart,sessions:[[date, [[HHMMSS,open,high,low,close,volume], ...]], ...]}`; response headers carry dataset ID and update time. | Raw bars have no explicit source time zone or interval end in the tuple. The adapter must use a documented source rule before creating a canonical candle. It must retain zero-volume bars even though the current replay preparation skips them. |
| `agent-decisions` | GET returns an array of rows with `ticker`, `target_date`, `version`, `mode`, model/effort, `as_of`, `sent_at`, `completed_at`, request/response hashes, `opinion`, `evidence`, and `usage`. Range reads omit large evidence and usage fields. POST can generate a new LLM decision. | GET only and bounded date range. A settings value `mode=on` is not a decision record or proof. Preserve absent evidence, rationale and timestamps as missing. |
| `agent-order-plans` | GET summary returns `{target_date,mode,version,action,completed_at}`; `detail=1` returns stored L4 rows. POST can generate a plan and has window/idempotency behavior. | Use detail only within the bounded adapter. Do not infer before/after values from a policy or join by date alone. Link with saved decision/plan IDs and hashes when present. |
| `point-b-replay` | GET returns a stored `point-b-replay-result-v1`; selector is either `resultId` or `{scope,stress}`. Payload includes policy, ticker, dataset, `onEligibility`, `sourceProof`, coverage, off/on and daily. POST runs replay and may write a result. | S0 only represents a synthetic unverified result. Do not call POST. `onEligibility` and nullable ON metrics remain unchanged; no 62-session verified result is supplied by S0. |
| `market-intelligence` | Local GET returns `{macro,macroAvailable,report,archive,enabled,recentDates,recentAvailability}`; `asOf` returns a time-scoped context and may include `reconstructed`. PATCH changes watchlist collection settings. | GET only. Preserve each record's published/captured/available/as-of time and phase. `enabled:null` and absent report/archive are unknown, not false/zero. |
| `docs/agentic-v1` | Fixed `agentic-v1` graph and schema cover snapshot → packet → A1/L4 decision → B plan → simulated order/fill → run result; hashes, source/custody, explicit date coverage, and null ON return/delta for ineligible populations are contractual. | Reuse as a nested source contract without changing or translating away its hashes or eligibility. The GUI wrapper is `prism-gui-v1`; it does not replace Agentic v1. |

## Source-to-GUI rules

- Canonical prices and quantities are decimal strings so the adapter does not round them through binary floating point.
- The source tuple's `volume: 0` is known zero. A missing/null volume stays null. They are not interchangeable.
- A timestamp-only legacy row may receive a display-only ID, marked `identityState: "derived-display-only"`; it cannot become a confirmed order/fill link.
- A missing bar does not remove a fill from the ledger and does not authorize interpolation. Its `barRef` stays null and linkage state stays unknown.
- Reason text is copied only from an identified source field. Empty, absent, or unlinked reason data stays null. The adapter never borrows a nearby decision's reason.
- Restored archives remain `restored`. Synthetic fixtures remain `synthetic`. Unknown custody remains `unverified`.
- A failure to query an allowlisted source is an error, not an empty list.
- `GET` on some current handlers still constructs a local store or queries Supabase. This is why the S0 staging server is independent and why S3 needs a separately verified read-only source boundary.
