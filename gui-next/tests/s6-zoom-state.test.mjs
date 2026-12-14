import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createLiveStatusZoomState} from '../screens/live-status/timeframe.mjs';

test('S6 begins on daily candles and zooms through weekly, daily, and minute states', () => {
  const zoom = createLiveStatusZoomState();
  assert.deepEqual(zoom.selection, {timeframe: '1d', mode: 'auto'});
  assert.deepEqual(zoom.zoomIn(), {timeframe: '1m', mode: 'auto'});
  assert.deepEqual(zoom.zoomOut(), {timeframe: '1d', mode: 'auto'});
  assert.deepEqual(zoom.zoomOut(), {timeframe: '1w', mode: 'auto'});
  assert.equal(zoom.zoomOut(), null);
  assert.deepEqual(zoom.zoomIn(), {timeframe: '1d', mode: 'auto'});
  assert.deepEqual(zoom.zoomIn(), {timeframe: '1m', mode: 'auto'});
  assert.equal(zoom.zoomIn(), null);
});

test('explicit timeframe switches stay fixed until auto mode is selected', () => {
  const zoom = createLiveStatusZoomState();
  assert.deepEqual(zoom.setFixed('1w'), {timeframe: '1w', mode: 'fixed'});
  assert.equal(zoom.resolveVisibleSessions(2), null);
  assert.equal(zoom.timeframe, '1w');
  assert.deepEqual(zoom.setAuto(), {timeframe: '1w', mode: 'auto'});
  assert.deepEqual(zoom.resolveVisibleSessions(120), {timeframe: '1d', mode: 'auto'});
  assert.equal(zoom.resetAuto(), null);
  assert.deepEqual(zoom.selection, {timeframe: '1d', mode: 'auto'});
});

test('unsupported timeframe and mode inputs are rejected', () => {
  assert.throws(() => createLiveStatusZoomState({timeframe: '5m'}), /timeframe must be/);
  assert.throws(() => createLiveStatusZoomState({mode: 'follow'}), /mode must be/);
  const zoom = createLiveStatusZoomState();
  assert.throws(() => zoom.setFixed('5m'), /timeframe must be/);
});
