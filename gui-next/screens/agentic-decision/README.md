# S7 · Agentic Decision

Read-only screen module for an already loaded `prism-gui-v1` `RunDetail`. It does not fetch data, call a model, persist state, or issue orders. Tests use only the S0 synthetic fixture.

## S10 mount handoff

From `gui-next/staging/app.mjs`:

```js
import {mountAgenticDecision} from '../screens/agentic-decision/index.mjs';

const agenticView = mountAgenticDecision({
  root: document.querySelector('[data-agentic-root]'),
  run: validatedRunDetail,
  evidence: validatedEvidenceRecords,
  selection: {decisionId: null, eventId: route.eventId, planId: null},
  onSelectionChange(selection) {
    // Persist only fields owned by the host route contract. decisionId and planId
    // are screen-local selections until a shared route contract adds them.
    updateRoute({runId: validatedRunDetail.runId, eventId: selection.eventId});
  },
});
```

Load `styles.css` from the host page with `<link rel="stylesheet" href="/screens/agentic-decision/styles.css">`; S10 must add that static asset to its staging allowlist. Keep the stylesheet as a separate file. Its selectors are scoped under `.s7-agentic`.

Inputs are:

- `root`: host-owned DOM element.
- `run`: one validated RunDetail. The module keeps only decisions, plans, events, and simulated orders whose `runId` exactly equals `run.runId`.
- `evidence`: canonical evidence records with their recorded provenance times.
- `selection`: optional exact `decisionId`, `eventId`, and `planId` values. Combined IDs are retained only when their recorded relationships agree.
- `onSelectionChange`: receives `{decisionId, eventId, planId}` after a user selects a recorded row.

The returned handle supports `update({run, evidence, selection, onSelectionChange})` and `destroy()`. Call `destroy()` when S10 unmounts or replaces the screen; it removes the delegated click listener and clears the host root.

## Selection and evidence rules

- Decision, plan, order, and fill links use recorded IDs in the same run. The screen never joins by date or symbol.
- Decision rows distinguish a recorded `WAIT` action from a missing decision. If a plan or event references a decision ID absent from the decision rows, S7 shows a missing-source placeholder with that exact ID and no decision claims. An empty difference list is not labeled “unchanged” unless the source explicitly records `differencesState: 'recorded'`; each displayed difference keeps its recorded status and before/after strings.
- Evidence is shown only when its recorded evidence ID is referenced and its `publishedAt` and `availableAt` are not later than the decision `asOf`. Late evidence is omitted with a timing notice.
- ON return and delta are rendered only when the shared coverage validator accepts an `eligible` record and both run and decision provenance are `observed`. The current 62-session fixture remains unverified and exposes no values.
- The shared RunDetail has `policyVersion` and recorded decision differences, but no base-policy input object. The screen states this gap and does not reconstruct policy inputs from plans or other records.
- The shared schema treats `RunDetail.orders` as opaque objects; it does not define `orderId`, `runId`, execution mode, or quantity fields. S7 only lists an order row when those exact IDs and `executionMode: 'simulated'` are present; linked fill events remain visible if the order object is missing.
- The shared route contract has `eventId`, but not `decisionId` or `planId`. S10 may route the selected event; keep decision and plan selection local until S0 extends that contract.

## S10 integration status

The **Agentic Decision** tab now loads the selected synthetic run and its evidence over bounded same-origin GET fixture routes. Selection routes only the shared `eventId`; decision and plan IDs stay local. The included 62-session coverage remains `unverified`, so no ON return or delta is displayed. Browser behavior remains pending the Windows loopback browser handoff.
