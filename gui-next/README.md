# PRISM GUI Next · S0

S0 establishes versioned contracts, validators, synthetic acceptance vectors, and an isolated loopback staging entrypoint. It does not replace or import the current dashboard, handlers, data stores, or trading/replay engines.

## Start the fixture staging page

From this directory, with Node.js 22.3 or newer:

```sh
npm run staging
```

The server binds only to `127.0.0.1:8283`. Open <http://127.0.0.1:8283>. To choose a different local port, use `npm run staging -- --port=0` (the server prints the assigned port). The page and every response are fixture-only and synthetic. The server has no production route, database, broker, order, or external-network adapter.

## Validate S0

```sh
npm test
```

The integration test starts the same `staging/server.mjs` entrypoint with an ephemeral loopback port and checks the page, the versioned read API, method rejection, route bounds, and security headers.

## Contract handoff

- `contracts/schema.v1.json` defines the normalized objects used by S1–S9.
- `contracts/api.v1.md` defines stable versioned routes and envelope behavior.
- `contracts/adapter-allowlist.v1.json` fixes bounded read-only source bindings; it is a specification, not a proxy to the existing application.
- `contracts/source-shapes.md` records the source structures inspected in the existing code and the mapping limits.
- `contracts/chart-dependency.md` records the pinned chart candidate, official metadata, and remaining S2 validation.
- `tests/fixtures/acceptance-v1.json` defines synthetic F01–F26 vectors; `tests/fixtures/synthetic-review.mjs` supplies the linked records.
- `tests/coverage-v1.md` maps each F01–F26 vector to its S0 assertion and dependent later session.

Breaking contract changes require `/api/gui/v2` and a new schema. V1 changes are additive only. Existing records are not rewritten to fit this contract.

## Chart candidate

`lightweight-charts` is pinned exactly to `5.4.0` in `package.json`; its transitive package versions and integrity hashes are locked in `package-lock.json`. S0 does not install `node_modules` or load the chart library. No CDN or remote runtime asset is used.
