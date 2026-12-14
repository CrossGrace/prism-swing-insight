# S10 Windows loopback browser handoff

WSL has no Chromium, Chrome, or Firefox binary available in `PATH`. Run the browser pass on the Windows PC against this worktree's random-port loopback stage. This is a manual checklist; no browser pass has been completed for the current revision.

## Start and connect

In WSL, from `gui-next/`:

```sh
npm run staging -- --port=0
```

Copy the printed `PRISM_GUI_STAGING_URL=http://127.0.0.1:<port>` into the Windows browser. If WSL localhost forwarding is unavailable, do not bind to `0.0.0.0`; report the forwarding issue and stop the browser pass.

Open DevTools Network before loading. Keep **Preserve log** enabled and verify every request stays on that exact loopback origin. The expected app reads are same-origin `/api/gui/v1/...` GETs plus same-origin JS/CSS, the pinned chart module, and its local license/notice. No credentials, account, broker, database, model, production API, or external host should appear.

## Viewports and layout

Check each screen at 390 px portrait, 768 px portrait, and desktop 1280 px or wider. At 390 px rotate to landscape, then rotate back. At 768 px also test landscape. At every size run:

```js
document.documentElement.scrollWidth <= window.innerWidth
```

It must be `true`. Check the bottom navigation remains reachable above the safe-area inset, content is not clipped, chart controls remain visible, and 200% browser zoom does not introduce horizontal scrolling or hide focused controls.

## Exact chart/event checks

1. Open **모의투자 정책 → 실행·복기**. Wait for the synthetic run and 1-minute candles.
2. In the trade list choose `fill-a2`. Confirm the chart selects the exact `bar-0911` marker and the detail panel shows only its recorded synthetic reason, fill `99500`, quantity `6`, and `eventId fill-a2`.
3. Choose `fill-a1` at the same bar and same price. Confirm its quantity `4` and reason A replace the details. The chart's coincident marker choice must offer both IDs.
4. Choose `fill-b1` at the same bar and price `99000`. Confirm its quantity `3` and reason C; neither prior reason may appear.
5. Tap the grouped `99500` marker at `bar-0911`, then explicitly choose `fill-a2`. Tap the separate `99000` marker and choose `fill-b1`. The exact event ID and its own detail must follow each choice.
6. Select the recorded `fill-no-bar` row. It must remain in the event list/detail with no chart marker or neighboring-bar substitution.
7. In **실전투자현황**, exercise `1분`, `일`, and `주` plus 확대/축소. Verify all three labels and the selected-resolution chart; every quote and candle must remain marked synthetic. The quote is a static snapshot, not a live stream.
8. In **Agentic Decision**, inspect `decision-present` and confirm only the stored before/after entry factor is shown. Confirm the 62-session ON return/delta remain `미검증` with no numeric result. Inspect the missing decision and verify it stays missing.
9. In **Market Intelligence**, confirm source state, source IDs, published/captured/available/as-of times, restored provenance, and future-evidence exclusion. URLs are text, not links.
10. In **실전투자 정책**, add a valid draft and navigate away/back. Confirm the memory-only draft is gone and no apply/save action is present.

## Review-blocker regression checks

1. Reload with DevTools Network open. Confirm `/contracts/contract.mjs` and every module in its import tree load from the same loopback origin with status 200. There must be no `node:` module request, missing import, or external request.
2. In DevTools request blocking, block `/api/gui/v1/manifest`, reload, then click each of the five top-level tabs. Each selected screen must show `계약 API 연결 실패 · unavailable`; no screen should remain blank.
3. With the `99500` grouped chart marker selected, confirm the detail pane keeps both `fill-a1` and `fill-a2` choices visible and the current route remains in place until one ID is chosen. Choose an ID and confirm only that event's detail appears.
4. Use Tab and Enter to choose from the grouped marker, then change the paper chart timeframe and run selector. Focus must remain visible on the current or matching control after each screen update.
5. Navigate from `fill-point-b` to **Agentic Decision**. Confirm the hash retains `run-synthetic-001`, `decision-point-b`, `plan-point-b-preopen`, and `fill-point-b`; changing a decision or plan must update the matching ID without replacing the run ID.
6. Open a paper-policy URL with a nonexistent `runId`. The screen must keep and name that exact ID as unavailable; it must not select the first listed run. Select the **정책** subview, change an event, and confirm `subview=policy` remains in the URL.

## Input, empty/error, and origin checks

- Use Tab / Shift+Tab and Enter / Space through the main navigation, subnavigation, timeframe controls, trade list, grouped marker choices, and policy draft controls. Focus must remain visible; selections must be announced or visibly selected.
- With DevTools request blocking or Offline mode, open each screen. Loading must resolve to a labeled error/unavailable state; no missing data may become zero, a nearby candle, a generated reason, or an estimated PnL.
- Load an unsupported route such as `/api/gui/v1/orders`, an unsupported symbol, an unsupported static path, and a non-GET request. Expect bounded 404/400/405 responses; no account/order route should resolve.
- Confirm there are no external requests after page load and no requests with cookies or authorization headers. Restore Network to Online before final fixture checks.

Record browser/version, Windows viewport/zoom, each check result, console errors, and any failed request. Do not mark browser E2E passed until this exact integrated page is exercised.
