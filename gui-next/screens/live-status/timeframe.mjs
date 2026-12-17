import {CHART_TIMEFRAMES, resolveAutomaticTimeframe} from '../../chart/index.mjs';

const TIMEFRAME_ORDER = Object.freeze(['1w', '1d', '1m']);
const MODES = new Set(['auto', 'fixed']);

function assertTimeframe(timeframe) {
  if (!CHART_TIMEFRAMES.includes(timeframe)) {
    throw new TypeError('timeframe must be 1m, 1d, or 1w.');
  }
}

/** Local screen zoom state; it never invents bars when a resolution is missing. */
export function createLiveStatusZoomState({timeframe = '1d', mode = 'auto'} = {}) {
  assertTimeframe(timeframe);
  if (!MODES.has(mode)) throw new TypeError('mode must be auto or fixed.');

  let currentTimeframe = timeframe;
  let currentMode = mode;

  function snapshot() {
    return Object.freeze({timeframe: currentTimeframe, mode: currentMode});
  }

  function update(nextTimeframe, nextMode) {
    assertTimeframe(nextTimeframe);
    if (!MODES.has(nextMode)) throw new TypeError('mode must be auto or fixed.');
    const changed = nextTimeframe !== currentTimeframe || nextMode !== currentMode;
    currentTimeframe = nextTimeframe;
    currentMode = nextMode;
    return changed ? snapshot() : null;
  }

  return Object.freeze({
    get timeframe() { return currentTimeframe; },
    get mode() { return currentMode; },
    get selection() { return snapshot(); },
    setFixed(nextTimeframe) { return update(nextTimeframe, 'fixed'); },
    setAuto() { return update(currentTimeframe, 'auto'); },
    resetAuto() { return update('1d', 'auto'); },
    zoomIn() {
      const currentIndex = TIMEFRAME_ORDER.indexOf(currentTimeframe);
      if (currentIndex === TIMEFRAME_ORDER.length - 1) return null;
      const visibleSessionCount = currentTimeframe === '1d' ? 5 : 120;
      const next = resolveAutomaticTimeframe({
        mode: 'auto', currentTimeframe, visibleSessionCount,
      });
      return update(next, 'auto');
    },
    zoomOut() {
      const currentIndex = TIMEFRAME_ORDER.indexOf(currentTimeframe);
      if (currentIndex === 0) return null;
      const visibleSessionCount = currentTimeframe === '1m' ? 10 : 180;
      const next = resolveAutomaticTimeframe({
        mode: 'auto', currentTimeframe, visibleSessionCount,
      });
      return update(next, 'auto');
    },
    resolveVisibleSessions(visibleSessionCount) {
      if (currentMode !== 'auto') return null;
      const next = resolveAutomaticTimeframe({
        mode: 'auto', currentTimeframe, visibleSessionCount,
      });
      return update(next, currentMode);
    },
  });
}
