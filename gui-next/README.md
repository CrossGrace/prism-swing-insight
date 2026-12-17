# PRISM GUI Next · S10 local integration

This is an isolated GUI staging surface. It mounts the five S1–S9 screen modules in one hash-navigable shell and serves only bundled synthetic fixtures. It does not import the repository dashboard, legacy handlers, data stores, trading/replay engines, production ports, or deployment configuration.

## Start an isolated fixture stage

Use Node.js 22.3 or newer. Start with an OS-assigned port so this worktree does not use the dashboard ports:

```sh
npm run staging -- --port=0
```

The server prints `PRISM_GUI_STAGING_URL=http://127.0.0.1:<port>`. It binds to loopback only. All browser reads are same-origin `GET` requests with credentials omitted; redirects and non-GET methods are rejected. The S6 quote is a static synthetic snapshot, not a market stream. Screen-owned S8 and S9 fixtures are marked synthetic, and the S8 draft exists only in the mounted screen's memory.

## Validate

```sh
npm test
```

The staging integration test starts this same entrypoint on a random loopback port. It checks screen assets, the pinned chart library and license routes, fixture envelopes, route bounds, method rejection, and security headers. No package fetch is needed when the lockfile-pinned dependency is already installed. Do not run `npm install` or `npm ci` online for this local stage.

If no WSL browser binary is available, follow [the Windows loopback browser handoff](staging/BROWSER_E2E_HANDOFF.md). Browser visual and touch checks are separate from `npm test`.

## Contract and fixture notes

- `contracts/schema.v1.json` and `contracts/api.v1.md` define additive `prism-gui-v1` data and route behavior.
- `contracts/adapter-allowlist.v1.json` describes bounded legacy source bindings. Staging does not call those handlers or use their sources.
- `tests/fixtures/acceptance-v1.json` and `tests/fixtures/synthetic-review.mjs` provide synthetic run events, candle bars, reasons, decisions, evidence, and an unverified coverage record.
- `screens/live-status/fixtures.mjs` exposes the existing S6 test fixture through exact static read routes for `1m`, `1d`, and `1w`.
- `screens/live-policy/fixtures.mjs` supplies S8's fictional policy aliases and memory-only draft fixture.
- `screens/market-intelligence/fixtures.mjs` supplies S9's synthetic market-provenance scenarios through the S3 normalizer.
- `chart/README.md` records chart conversion and marker identity rules. `staging/THIRD_PARTY_NOTICES.txt` and the local license route retain Lightweight Charts attribution and license.

Breaking schema changes require `/api/gui/v2`. V1 changes remain additive. No staging fixture is a real quote, account, trade, reason, performance result, market observation, or policy.
