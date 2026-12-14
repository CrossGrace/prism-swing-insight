# S9 · Market Intelligence

Read-only screen module for an S3-normalized `MarketIntelligence` record. It puts the recorded changes and follow-up checks first, then macro and per-symbol impacts, then the original source observations with their exact IDs and times. Report summaries and source observations remain separate.

All local examples and tests are synthetic. The screen has no `fetch`, storage, provider, broker, account, database, order, external-link navigation, or model-call code. S10 owns routing, loading the approved S3 adapter, and connecting this component to the shell.

## S10 integration

Import the module from `gui-next/staging/app.mjs` or the future host-owned entrypoint. Load the screen stylesheet only for the mounted route:

```js
import {
  MARKET_INTELLIGENCE_STYLESHEET,
  mountMarketIntelligence,
} from '../screens/market-intelligence/index.mjs';

const style = document.createElement('link');
style.rel = 'stylesheet';
style.href = MARKET_INTELLIGENCE_STYLESHEET;
document.head.append(style);

const view = mountMarketIntelligence({
  root: document.querySelector('[data-screen="market-intelligence"] [data-s9-mount]'),
  record: approvedS3NormalizedMarketIntelligence,
  // When reviewing an earlier decision, pass that exact recorded decision as-of.
  // If omitted, the record's own asOf is used as the display cutoff.
  asOf: '2026-12-14T10:10:00+09:00',
  selectedSymbol: null,
  selectedEvidence: null,
  onSelectionChange(selection) {
    // Route only the selected symbol or exact {sourceRecordId, evidenceId} pair.
    updateMarketIntelligenceRoute(selection);
  },
});

// On route teardown:
view.destroy();
style.remove();
```

The returned handle supports `update({record, asOf, selectedSymbol, selectedEvidence, onSelectionChange})`, `getState()`, and `destroy()`. `destroy()` removes the delegated click listener and empties only the dedicated root. The module does not create timers, global handlers, requests, or external links.

## Input contract

`record` is the S3 `MarketIntelligence` normalized object, not the raw provider response or an API envelope. It has the existing contract fields: `symbol`, `asOf`, `report`, `archive`, `macro`, `availability`, `evidence`, and `provenance`. Evidence rows must retain their canonical `evidenceId`, `kind`, `title`, `text`, `url`, and provenance (`sourceRecordId`, `evidenceState`, `publishedAt`, `capturedAt`, `availableAt`, `asOf`). Unknown source fields remain in the adapter record but are not rendered by this screen.

S0 deliberately leaves `report`, `archive`, and `macro` opaque. For S9 summaries and impact cards, an approved S3 read model may expose these optional report fields without changing the shared schema:

```js
record.report = {
  asOf: '2026-12-14T10:04:00+09:00',
  publishedAt: '2026-12-14T10:05:00+09:00', // nullable or absent when not recorded
  availableAt: '2026-12-14T10:06:00+09:00',
  summary: 'Stored report summary',
  keyChanges: [{
    id: 'source-summary-id',
    title: 'Recorded change title',
    summary: 'Stored summary text',
    action: 'Stored follow-up check', // null means explicitly no action; absent means unrecorded
    evidenceIds: ['exact-evidence-id'],
  }],
  macroImpacts: [{
    id: 'source-impact-id', indicator: 'Recorded indicator',
    previousValue: '4.00', currentValue: '4.10', unit: '%',
    impact: 'Stored macro impact wording', evidenceIds: ['exact-evidence-id'],
  }],
  symbolImpacts: [{
    id: 'source-impact-id', symbol: 'SYNTH-KR-001', name: 'Recorded display name',
    impact: 'Stored impact wording', facts: ['Stored fact'],
    interpretation: 'Stored interpretation', gaps: ['Stored uncertainty'],
    evidenceIds: ['exact-evidence-id'],
  }],
};
```

The screen displays only string values from this view shape. It never calculates a percentage or delta. A summary row is shown only if the report has explicit `asOf` and `availableAt`, every cited `evidenceId` resolves to exactly one evidence row, each cited row has a known `availableAt`, and no known publication, availability, or as-of time is later than the requested cutoff. If any citation is absent, duplicated, late, or time-unknown, the summary body is hidden and the gap is shown. Source text with missing availability time is hidden. With no valid cutoff, report summaries and source bodies stay hidden.

For a historical decision, S10 must pass that decision's exact `asOf`. The view does not infer the cutoff from the current clock. `capturedAt`, `publishedAt`, `availableAt`, and `asOf` stay separately labeled; source recency is calculated from `availableAt` to the displayed cutoff. The screen shows elapsed time and does not invent a stale threshold.

Summary IDs and `evidenceIds` are never matched by date, symbol, title, or row order. Original `evidence.text` and `url` are rendered as text in a separate source register; URL strings are not links. `observed`, `restored`, `synthetic`, `missing`, `unverified`, and `invalid` retain distinct labels. Synthetic records show a prominent synthetic-data notice.

## Synthetic fixture and checked cases

`fixtures.mjs` includes a fake S3 source payload with a stored report summary, a recorded follow-up check, exact macro and symbol impacts, synthetic source observations, a restored-source scenario, a missing reference, unknown availability time, and a future-dated source. The fixture file states that all values and source references are synthetic. It must not be used as market evidence.

`tests/s9-market-intelligence.test.mjs` checks:

- S3 normalizer output mounts and renders the report summary separately from original macro/news observations.
- Exact evidence IDs, source record IDs, reference strings, all four time fields, provenance labels, and elapsed recency remain visible.
- Macro values stay as their recorded strings; the screen does not calculate a delta.
- Missing, duplicate, future, or time-unknown references cannot substantiate a summary. Future text and titles are absent from historical output.
- Stored per-symbol facts, interpretation, and gaps are displayed only with safe exact source links.
- Synthetic/restored/observed status labels remain separate, symbol/source selection emits exact identities, and `destroy()` removes the listener and clears the mount root.
- Stylesheet selectors stay within `.s9-market-intelligence`.

## Integration gaps

- The current S0 staging fixture's Market Intelligence record is explicitly `missing`; it has no report or evidence. S9 does not substitute the S9 test fixture into staging.
- S3 currently validates and preserves `report`, `archive`, and `macro` as opaque objects. S10 must use only an approved S3/mock read model and confirm that the optional report subshape above is present before passing it to S9. Missing fields remain visible as gaps.
- S10 has not added a mount slot, route, stylesheet allowlist, or browser entrypoint in this S9 change. Screen-level tests do not claim integrated browser behavior.
- This screen reports exact recency age but has no stale-age threshold. It does not turn a market article or macro impact into a buy, hold, or sell rule.
