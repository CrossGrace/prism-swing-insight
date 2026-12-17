# S5 · 모의투자 정책 화면

화면 전용 모듈입니다. 저장된 정책 버전 참조, 저장된 실행, 캔들 복기, 주문 단계, 체결별 원본 근거를 보여줍니다. 정책 저장과 시뮬레이션 실행 기능은 없습니다. 화면은 직접 `fetch`, 저장소 접근, 계좌 접근, AI 호출을 하지 않습니다.

## S10 mount 계약

S10은 S1의 `paper-policy` 화면 안에 전용 빈 요소를 만들고 아래 모듈을 연결합니다. 같은 폴더의 CSS는 루트 안에서만 적용됩니다.

```js
import {
  mountPaperPolicy,
  PAPER_POLICY_STYLESHEET,
} from '../screens/paper-policy/index.mjs'; // from gui-next/staging/app.mjs

const style = document.createElement('link');
style.rel = 'stylesheet';
style.href = PAPER_POLICY_STYLESHEET;
document.head.append(style);

const paperPolicy = mountPaperPolicy({
  root: document.querySelector('[data-screen="paper-policy"] [data-s5-mount]'),
  initialRoute: parseHashRoute(location.hash),
  api: {
    listRuns: ({symbol, signal}) => readGuiV1(`/runs?symbol=${encodeURIComponent(symbol)}`, {signal}),
    getRun: ({runId, signal}) => readGuiV1(`/runs/${encodeURIComponent(runId)}`, {signal}),
    getCandles: ({symbol, venue, timeframe, signal}) => {
      const query = new URLSearchParams({symbol, venue, timeframe});
      return readGuiV1(`/candles?${query}`, {signal});
    },
  },
  onRouteChange: route => setGuiRoute(route),
  onNavigateToDecision: ({route, decisionId, eventId}) => {
    openAgenticDecision({route, decisionId, eventId});
  },
});

await paperPolicy.ready;
// On S10 screen teardown:
paperPolicy.destroy();
style.remove();
```

`readGuiV1` is an S10-owned, same-origin `GET` adapter. Each function returns its full `prism-gui-v1` envelope, including `resource`, `meta.readOnly`, and `meta.sourceState`. The screen expects `runs.data.items` with `runId` and, when recorded, `policyVersion`, `symbol`, `venue`, and `createdAt`. `run.data` is the S3-normalized run object with `runId`, `symbol`, `venue`, `policyVersion`, `events`, and `orders`; candle data is an S3-normalized candle series. The run may include normalized `orderPlans`.

Pass the exact selected symbol, run ID, policy version, KST session date, and event ID from S1 route state. The module defaults to `1m` only when the route has no timeframe. It reads existing records only. A changed policy version filters the saved run list and never starts a run. If a requested run, series, field, reason, or link is unavailable, the screen labels it `unavailable` or `기록 없음` and leaves the source value absent.

S10 must bundle or serve `chart/index.mjs` and the lockfile-pinned `lightweight-charts@5.4.0` as same-origin assets, following the S2 chart handoff. The component has no external asset URL.

## Selection and evidence rules

- A selected event is identified only by its unique source `eventId`. The selection is never keyed by timestamp, price, order ID, or row position.
- A S3 `derived-display-only` event may be inspected in the local list, with its ID state visible, but it cannot populate a cross-screen event route or Agentic handoff.
- S2 chart selection passes through unchanged. A coincident marker opens each original event ID as a separate choice. Choosing a list row calls S2 `selectEventFromList(eventId)` so the chart can move to its exact linked marker.
- The detail panel reads price, quantity, reason, provenance, `orderId`, `fillId`, and `decisionId` from that same event. It does not borrow a nearby record's reason. A missing reason remains `기록된 판단 이유 없음 · missing`.
- The S5 candle review opts into a charcoal chart palette and an inline, color-independent legend. Each recorded plotted signal or fill gets its own keyboard and touch label; labels move around collisions while connector points and Lightweight Charts markers retain the exact source bar and price. Signal, order, fill, and synthetic evidence remain distinct.
- The selected event's Agentic effect is read only through the same run's exact `decisionId` or recorded `fillIds` link. Action and policy differences stay unavailable or missing when the source does not record them.
- Signals, submitted orders, accepted orders, fills, cancellations, expirations, and rejections retain their own event kind. Order summary quantities and status are shown from the run's recorded `orders` array.
- Recorded order plans stay in their own list with their source `planId`, `decisionId`, times, price, quantity, and reason. The screen does not convert a plan into an order or fill.
- The Agentic handoff receives the selected event's exact `decisionId`, `eventId`, and run route. If the event has no `decisionId`, the handoff is unavailable.
- Source evidence labels remain `observed`, `restored`, `synthetic`, `missing`, `unverified`, or `invalid`. The screen does not calculate or claim performance.
- `destroy()` aborts outstanding reads, removes delegated listeners, destroys the S2 chart, and empties only the dedicated mount root. S10 also removes the stylesheet link and must not mount a second instance into the same root.

## S10 integration gaps

- S10 mounts this module in the **모의투자 정책** tab, serves the module and chart assets from the same-origin static allowlist, and destroys the instance when the route changes.
- S0 has no policy catalog or policy-definition read resource. The screen derives version choices only from versions explicitly present in run summaries. Policy definitions stay `unavailable` until a canonical read interface exists.
- The loopback fixture run summary includes its explicit synthetic `policyVersion`, `symbol`, and `venue`; it does not represent a stored or live run.
- The paper run fixture provides only its exact `1m` candle series. `1d` and `1w` requests remain unavailable; the screen does not resample or substitute bars.
- Browser marker hit testing and visual behavior are pending the Windows loopback browser handoff.
