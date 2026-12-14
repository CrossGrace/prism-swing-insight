# Chart dependency candidate for S0

**Pinned candidate: `lightweight-charts@5.4.0`.** Official npm metadata lists 5.4.0 as the current `latest` tag; the tagged upstream `package.json` identifies the package as an ES module, lists `Apache-2.0`, requires Node `>=22.3`, and pins its runtime dependency `fancy-canvas` to `2.1.0`. The exact package version is pinned in `package.json`; `package-lock.json` pins registry URLs and integrity values.

Official references checked on 2026-12-14:

- [npm package metadata and version history](https://www.npmjs.com/package/lightweight-charts?activeTab=versions)
- [upstream v5.4.0 package.json](https://github.com/tradingview/lightweight-charts/blob/v5.4.0/package.json)
- [upstream v5.4.0 Apache-2.0 license](https://github.com/tradingview/lightweight-charts/blob/v5.4.0/LICENSE)
- [upstream v5.4.0 NOTICE](https://github.com/tradingview/lightweight-charts/blob/v5.4.0/NOTICE)
- [official v5 API MouseEventParams](https://tradingview.github.io/lightweight-charts/docs/5.0/api/interfaces/MouseEventParams)
- [official v5 release notes](https://tradingview.github.io/lightweight-charts/docs/release-notes)

The package is a candidate, not a completed legal or chart-accuracy review. Apache-2.0 attribution/notice obligations and compatibility with this repository's distribution terms still need a release review. S0 does not install or import the package, and its staging page uses same-origin local files only.

## S2 validation plan

1. Bundle locally from the lockfile; no CDN or runtime fetch.
2. Record minified and gzip bundle sizes from the built artifact before setting a budget.
3. Verify the tagged type definitions expose `MouseEventParams.hoveredInfo.objectId` (or the documented `hoveredObjectId`) and `subscribeClick` for object selection.
4. Give each marker the immutable GUI `eventId` as its object ID. A click must return exactly that ID; time/price are display coordinates only.
5. Browser-test desktop and touch with coincident same-price fills, distinct same-minute prices, zoom/pan, and bar gaps. If marker selection does not return the exact ID, use a separate hit-test overlay and keep the same contract.
6. Retain the keyboard-accessible event list as the authoritative alternate selection path.

The actual bundle size and mobile marker hit testing are **not measured in S0**.
