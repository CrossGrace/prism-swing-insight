# S2 chart adapter

This folder owns the chart conversion and rendering boundary for `prism-gui-v1`. It imports the lockfile-pinned `lightweight-charts@5.4.0`; it has no fetch, storage, account, order, or broker calls.

## Public entry

`index.mjs` exports `createPrismChart`, `prepareChartData`, `buildTradeMarkers`, the timeframe helpers, the selection model, and the library attribution. `createPrismChart` takes a container and an `onEventSelection` callback. Its `setData(series, events)` method accepts only the frozen candle and event shapes; `setTimeframe(series, events, {cursorSessionDate})` keeps an exact selected exchange session date when that date exists in the new series. `selectEventFromList(eventId)` is the keyboard accessible list-to-chart hook: it highlights and scrolls to the exact linked marker while preserving each source event. A missing marker leaves the viewport unchanged. Chart clicks return the exact source `eventId`; coincident chart points return a group containing every original event for an explicit choice.

## Chart data rules

- Intraday bars use the exact `startAt` instant as UTC seconds; displayed times follow the series exchange time zone (`Asia/Seoul` for KRX, `America/New_York` for US venues). Daily and weekly bars use the source `sessionDate` as a business-day axis value. Displaying the same instant in a browser with another local time zone does not change the labels.
- OHLC and known volume values come from their original decimal strings. The original normalized records remain available in the returned `prepared` maps. Known zero volume is a plotted zero; missing volume has no histogram point and stays `missing` in `volumeStateByBarId`.
- Explicit, same-session 1-minute `source_gap` intervals may add Lightweight Charts whitespace entries. These entries have no OHLC and are not candles. Other gaps remain in `prepared.gaps`; the adapter never infers a calendar or invents missing bars.
- A signal marker uses the recorded signal price. A fill marker uses the recorded fill price. An event without a recorded kind, side, source ID, price, or exact `barRef` remains in `unplacedEvents`; it is never moved to a neighboring candle. Order prices do not become fill prices.
- The library receives one marker for each exact time/price point. When multiple records share that point, the marker opens an event group instead of discarding or silently choosing an event. `createTradeSelectionModel` synchronizes chart and event-list choices while returning the untouched original event, including its own reason and evidence state. The paper-policy screen may supply an `eventLabelLayer`; it gets one keyboard and touch button per plotted source event. Those pills fan out from the unchanged marker coordinates and retain a connector to the exact candle and price. Missing-price or missing-bar events stay in the source list without a fabricated chart anchor.
- Automatic resolution follows the frozen 5/10/120/180 session thresholds. Manual mode holds its selected timeframe. Callers fetch the selected timeframe through their assigned read-only adapter and retain the exact cursor session date.

## S10 integration status

The random-port `npm run staging -- --port=0` entrypoint mounts the chart in **모의투자 정책** and **실전투자현황**. Its explicit static allowlist serves this folder and the installed, lockfile-pinned `lightweight-charts@5.4.0` standalone module from the same origin. The browser import map's SHA-256 is included in CSP; there is no CDN or external runtime module.

1. Mount `createPrismChart` inside the S1 shell on the relevant screen while preserving the exact navigation labels `실전투자현황`, `실전투자 정책`, `모의투자 정책`, `Market Intelligence`, and `Agentic Decision`, plus existing dashboard routes.
2. Serve or bundle this folder and the exact locked `lightweight-charts@5.4.0` distribution as same-origin assets. A browser import map may map the bare `lightweight-charts` import to the local `lightweight-charts.standalone.production.mjs`; a local bundle is also valid. Do not use a CDN. Keep the S0 loopback binding and same-origin CSP.
3. Supply S3-normalized candle and simulated-event records only. Pass the same source event list to the accessible trade list; on a chart event, show that exact event's own recorded reason, quantity, prices, and observed/restored/synthetic/missing state. For a coincident group, present every event as a separate choice. Do not select an adjacent bar when `barRef` is absent.
4. Connect list selection back to the chart with `selectEventFromList(eventId)`. Keep missing, restored, synthetic, and unverified evidence states explicit. Do not add account/order/write APIs or a real market feed.
5. Connect zoom-based automatic resolution through `resolveAutomaticTimeframe`; keep the user-selected resolution fixed in manual mode. Keep the visible session date when a new timeframe is loaded; if the requested session is absent, do not substitute a nearby date.
6. Run browser checks from the integrated entry point on desktop and touch/mobile for F01–F03, F08–F12, F22, and F26: exact point coordinates, object-ID selection, duplicate-position choices, exchange-time labels in a different browser time zone, partial candles, gaps, cursor retention, zoom/pan, and 200% zoom. These checks are pending the Windows loopback browser handoff.

S10 keeps exact `eventId` selection and group choices in S5. The S6 quote is a static synthetic snapshot; no live market feed is attached. Unit and random-port HTTP checks do not claim browser hit-testing or visual completion.

## Attribution

The chart keeps the library's built-in attribution logo enabled and exports a visible attribution target for S10. Retain this notice in any user-facing integration:

> TradingView Lightweight Charts™
>
> Copyright (с) 2025 TradingView, Inc. https://www.tradingview.com/

The library is Apache-2.0. S10 serves the pinned package license at `/third-party/lightweight-charts-LICENSE.txt` and carries the attribution text in `staging/THIRD_PARTY_NOTICES.txt`. This local staging integration does not change package or lock files.
