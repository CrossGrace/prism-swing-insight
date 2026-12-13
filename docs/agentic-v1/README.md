# Agentic Decision v1 contract

Status: fixed for S0 at M0 e0b8e357d4d6fe11af503e6498a09ca318e66ebd. This is a contract and fixture set; it adds no runtime route and changes no trading code.

## Scope and invariants

The immutable record graph is:

snapshot → packet → A1/L4 decision → B plan → simulated orders → simulated fills → run result

See schema.json and the independent acceptance vectors under tests/fixtures/agentic-v1. Prices and cash are KRW. Trade dates are KRX session dates in Asia/Seoul. Instants must be RFC 3339 with an explicit offset.

Snapshot source and custody are separate. source is observed or synthetic; origin is direct_capture, restored_archive, or synthetic_fixture. An archived observed record remains restored, never observed-measured. A run is observed only when every expected date has contemporaneous observed inputs and completed, hash-verified A1/L4 records. Restored or synthetic dates make measured ON performance ineligible. Mixed dates remain separate and classify the run as mixed. Missing dates stay in the denominator.

### OFF and ON

- decisionMode=off runs the fixed baseline only. It reads or creates no Agentic decisions/plans and makes zero provider calls.
- decisionMode=on defaults to replaySource=existing_records. It reads completed local records, makes zero provider calls, and creates zero decisions. Missing or invalid records remain missing or invalid; there is no implicit live capture, retry, backfill, or synthetic substitution.
- ON does not itself establish measured performance. If every expected date is not eligible, onNetPct and differencePctPoints are null.
- WAIT with zero orders is valid. A missing decision and zero-order WAIT are distinct.
- persistResult=false is preview-only and writes zero rows/files, including no idempotency record. persistResult=true stores one immutable run result after validation; input artifacts are referenced, never rewritten.
- A saved idempotencyKey retried with the same payload hash returns the original run. The same key with a different hash returns 409 and changes no row. Preview does not reserve the key.

## Artifact and state transitions

Sealed artifact records are immutable. Corrections create a new identifier and explicit supersession link.

| Layer | Required linkage | State rule |
|---|---|---|
| Snapshot | ticker, tradeDate, source, origin, asOf, evidence refs, content hash | captured → sealed, or rejected |
| Packet | snapshot ID/hash, asOf, evidence IDs, content hash | assembled → sealed, or rejected; evidence must be available by asOf |
| Decision | packet ID/hash, stage/version, policy hash, sent/completed times, request/response hashes | pending → completed, failed, or unverified; replay never regenerates it |
| Plan | A1/L4 decision IDs, policy hash, weights/targets, input hash | planned → accepted or blocked; WAIT/AVOID keep owning-policy meanings |
| Mock order | run/date, plan, stage, limit, simulated status | proposed → filled, expired, or cancelled_exit; terminal states do not regress |
| Mock fill | order ID, date/minute, side, price, quantity, costs | append-only; positive quantity and eligible bar volume required |
| Run | request hash, expected dates, per-date class, artifact IDs, coverage and result hash | received → validated → replayed → previewed, or persisted → readback_verified; invalid input is rejected; runtime/storage errors are failed |

Enforce capturedAt ≤ availableAt ≤ asOf ≤ sentAt ≤ completedAt. For B stages, A1.completedAt ≤ L4.sentAt; each stage is at most 45 seconds, and both finish before 08:50:00 KST. A time inversion is HTTP 422. Never sort timestamps to make bad records pass.

The expected trade-date list is explicit, sorted, unique and inclusive. There is exactly one session slot per date. A missing date is represented as classification=missing with empty artifact refs; it is never omitted or replaced by shifting later dates. Verify the KRX calendar before constructing the list.

## HTTP contract

The reference S6 surface is POST /api/agentic/v1/point-b/replay. It is proposed only; S0 does not implement a route. It is local-only and makes no external requests.

| HTTP | code | Meaning |
|---|---|---|
| 200 | REPLAYED | Preview completed, or same-key/same-hash saved request returned its original result |
| 201 | CREATED | New validated result was saved and read back |
| 400 | INVALID_REQUEST | Malformed JSON, required field missing, invalid identifier/date syntax |
| 404 | RUN_NOT_FOUND | Saved run does not exist |
| 409 | IDEMPOTENCY_CONFLICT | Same idempotency key is bound to a different payload |
| 422 | CONTRACT_VIOLATION | Well-formed data violates chronology, date coverage, policy, provenance or linkage |
| 502 | RESPONSE_HASH_MISMATCH | Stored response text differs from its digest; never accept it as a decision |
| 503 | STORAGE_UNAVAILABLE | Local persistence or required local input unavailable; no partial success |
| 500 | INTERNAL_ERROR | Unexpected failure; redact stack, credentials and raw response text |

Error body:

    {
      "contractVersion": "agentic-v1",
      "error": {
        "code": "CONTRACT_VIOLATION",
        "message": "The decision timestamps are out of order.",
        "retryable": false
      }
    }

Never turn a failed read into empty success. A response hash mismatch is terminal for that record; do not call a provider to replace it.

## CLI and API compatibility

The existing file-based command stays compatible:

    node tools/point_b_agentic_cli.mjs replay <input.json> <records-dir> [--stress] [--validation]

Its JSON output retains scope, stress, coverage, off, on, differencePctPoints and daily. coverage retains expected, observed, simulated, missing, status; status stays ON, PARTIAL, SYNTHETIC or UNVERIFIED. off/on retain netPct, orders and completed; on.netPct and differencePctPoints allow null. daily retains date, status, synthetic, hasPriorClose, submitted and fills. The API nests this unchanged output at pointBReplay.

Reference API input (record references only; no arbitrary local paths):

    {
      "contractVersion": "agentic-v1",
      "idempotencyKey": "0193c6f0-7e84-7b63-85ba-35489d6fa8e1",
      "ticker": "010060",
      "window": {
        "startDate": "2026-12-11",
        "endDate": "2026-12-11",
        "expectedTradeDates": ["2026-12-11"]
      },
      "decisionMode": "on",
      "replaySource": "existing_records",
      "persistResult": false,
      "policy": {
        "profile": "point-b",
        "decisionVersion": "point-b-research-v1",
        "policySha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      },
      "costs": { "feeBps": 10, "sellTaxBps": 20, "slippageBps": 20 },
      "sessions": [{
        "tradeDate": "2026-12-11",
        "classification": "observed",
        "snapshotRef": {
          "id": "snapshot-20261211",
          "sha256": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
        },
        "packetRef": {
          "id": "packet-20261211",
          "sha256": "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc"
        },
        "decisionRefs": [
          { "id": "decision-a1-20261211", "stage": "A1" },
          { "id": "decision-l4-20261211", "stage": "L4" }
        ],
        "planRef": {
          "id": "plan-20261211",
          "sha256": "dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd"
        },
        "marketRef": {
          "datasetId": "oci-minutes-fixture-v1",
          "sha256": "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee",
          "priorCompleteClose": 100000,
          "barCount": 1
        }
      }]
    }

RunResultV1 contains contractVersion, runId, idempotencyKey, payloadSha256, ticker, createdAt, decisionMode, replaySource, persistResult, state, classification, coverage, executionAudit, sessions, pointBReplay and performance. Preview has state=previewed, storageWrites=0, storedAt=null. A saved response includes its result ID and verified readback state. Synthetic/restored/missing/invalid dates make measured performance ineligible; ON return and delta are null. See fixtures for the exact output shape.

The canonical payload digest is SHA-256 of RFC 8785 JSON Canonicalization Scheme bytes before result fields are added. Include policy version/hash, per-date mode/source, dataset hashes and costs. Existing upstream requestSha256 and responseSha256 stay SHA-256 over the exact serialized request body and exact response text; they are distinct from payloadSha256. hash-vectors.json fixes that distinction.

## Compatibility promises

- Existing Point A A1 rows keep target_date, ticker, version, mode, model, effort, as_of, completed_at, opinion, evidence and usage. L4 keeps the same envelope and opinion fields, including a1Action, entryFactor, spacingFactor, weights, targetFactors and evidence_ids.
- Point A WAIT keeps its current meaning: baseline mechanical plan remains eligible; AVOID blocks new/additional buys. New Point B WAIT blocks new/additional buys for that B date.
- A1 and L4 currently share prism_agent_daily_decisions and are distinguished by version/mode/date. B-only records use a separate namespace/key space. S0 changes no existing rows or B serialization.
- Legacy Point B CLI output keys and coverage status values stay stable. Additional contract metadata lives in the API envelope.
- Existing OFF baseline outputs, fixed B replay behavior, costs and sample scope are not recalculated by S0. The attached M0 report records original Point A +41.8127% (9 completed, MDD 5.2250%), fixed Point B +24.9082555% (317 orders, 8 completed), stress B +18.74515875% (321/8), and 26-day validation B +10.5329635% (140 orders, 4 completed). These are historical references only; S0 did not rerun them or claim measured results. Contract hashes/examples define linkage, not a backtest result.

## Known gaps carried to S2/S3

These are evidence in the isolated M0 probes and execution plan, not S0 fixes:

- Local simulation with retrospective plus two-day order-plan modes returned HTTP 400 before data lookup; mock.log records zero rows. The equivalent observed request returned 201 and stored one row. S2 must reproduce the local handler case.
- A local request with persistResult=false returned 201 and increased SQLite rows to 1. Preview must return a complete result while writing zero rows; S2 must assert before/after counts and reopen.
- M0 GET list/detail omitted created_at and UI formatting raised Invalid time value twice. Single-date/ranged reads worked; end-only unexpectedly returned four rows. S2/S3 must test missing-date readback and end-only range validation. Do not invent timestamps or dates.

S0 does not change those server behaviors. The attached execution plan and local probe logs remain the reproduction sources. Follow-up S2/S3 tests must exercise the real local handlers and isolated SQLite, not just these schema fixtures.
