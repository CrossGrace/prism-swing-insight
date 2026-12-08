# Agentic stateful research lane

Scope: simulation only. Existing PointA, L1 ingestion, L2 A1, L4-v1/v2 and stored History are not migrated or overwritten.

- L4-v3-stateful executes chronological sessions using only the previous completed account state and point-in-time evidence. The existing replay engine is reused; prefixes are replayed to reconstruct state without relying on mutable client state.
- Cache keys bind validated policy parameters, dataset identity and pre-open portfolio state. Daily records remain insert-only in the existing A1/L4 ledger. Rerunning a failed workflow reconstructs prefixes from cached daily records. It is not an exact process checkpoint; no automatic retry is enabled.
- Buy orders reserve capital and quantities before the replayed session. The new experimental fill model uses 5% of a bar's volume for buy fills; partially filled stages cancel the remaining quantity. This is a conservative research assumption, not exchange queue reconstruction. Existing hard stop and time exit remain unchanged. Sell limits are contingent on filled position average, not absolute pre-submitted prices. Exchange tick schedule, sell-side volume queue model and live order routing are not implemented.
- Strict coverage rejects missing prior close or incomplete sessions; the first dataset date may need an earlier warmup session. Historical reconstructed opinions remain retrospective, not observed forward evidence.
- Server job dispatch uses the existing PRISM_MINUTE_WORKFLOW_TOKEN and workflow on main. The preview cannot dispatch code not yet merged; test browser flow with mocked endpoints, and verify deployment/auth/permissions separately. No new DB schema needed.
- Optional AGENTIC_COST_RATES repository variable is a JSON object with positive inputUsdPerMillion, cachedUsdPerMillion, outputUsdPerMillion, krwPerUsd. Estimated full-run cost includes both A1 and L4 token receipts, including reused decisions, not marginal rerun billing. Missing usage or rates produces unknown cost. No model prices are assumed.
- Compare all four arms with common dataset, and compare resting / A1 / L4 under the same new fill model. No profitability promotion from this implementation alone. Holdout and actual provider experiments are outstanding.

The public GitHub workflow input is AES-256-GCM encrypted and owner-bound by HMAC. Netlify and Actions must use the same SUPABASE_SECRET_KEY value; job payloads and secrets must not be printed. Browser smoke covers desktop/mobile with fixture endpoints, not actual provider calls.
