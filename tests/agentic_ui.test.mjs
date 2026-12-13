import test from 'node:test';
import assert from 'node:assert/strict';
import {webcrypto} from 'node:crypto';
import {orderPlanVersion} from '../tools/agent_order_plans.mjs';
import {POINT_A} from '../dashboard/swing/policy-lab/runtime/point-a.mjs';
import {
  createPointBReplayController,
  decisionModeLabel,
  formatRecordTime,
  normalizePointBReplay,
  orderPlanVersionFor,
  pointBSourceLabel,
} from '../dashboard/swing/policy-lab/agentic-decision-view.mjs';

globalThis.crypto ??= webcrypto;

const response = body => ({ok: true, json: async () => body});

test('L4 version in the UI matches the saved-plan API contract', async () => {
  assert.equal(await orderPlanVersionFor(POINT_A.policy), orderPlanVersion(POINT_A.policy));
});

test('null and invalid record timestamps remain visibly unknown', () => {
  assert.equal(formatRecordTime(null), '시각 미기록');
  assert.equal(formatRecordTime(''), '시각 미기록');
  assert.equal(formatRecordTime('not-a-date'), '시각 미기록');
});

test('fixture and restored Point B ON claims stay UNVERIFIED with null ON return and delta', () => {
  const fixture = normalizePointBReplay({record: {
    id: 'fixture-run', created_at: null, persisted: false, mode: 'observed', sourceClass: 'fixture',
    policyVersion: 'point-b-research-v2', result: {
      coverage: {expected: 1, observed: 0, simulated: 1, missing: 0, status: 'SYNTHETIC'},
      off: {net: 1.2, orders: [{}, {}], completed: 1}, on: {net: 4.2, orders: [{}], completed: 1},
      difference: 3, daily: [{date: '2026-12-11', synthetic: true}],
    },
  }});
  assert.equal(fixture.status, 'SYNTHETIC');
  assert.equal(fixture.createdAt, null);
  assert.equal(fixture.synthetic, true);
  assert.equal(fixture.on.netPct, null);
  assert.equal(fixture.differencePctPoints, null);
  assert.equal(pointBSourceLabel(fixture), '합성 fixture · 실측 아님');
  assert.match(decisionModeLabel({mode: 'observed', sourceClass: 'fixture'}), /실측 아님/);

  const restored = normalizePointBReplay({record: {
    mode: 'retrospective', sourceClass: 'restored', result: {
      coverage: {expected: 2, observed: 2, simulated: 0, missing: 0, status: 'ON'},
      off: {net: 1}, on: {net: 5}, difference: 4,
    },
  }});
  assert.equal(restored.status, 'UNVERIFIED');
  assert.equal(restored.rawCoverageStatus, 'ON');
  assert.equal(restored.on.netPct, null);
  assert.equal(restored.differencePctPoints, null);
  assert.equal(pointBSourceLabel(restored), '과거 복원 · 실측 아님');
});

test('only observed, sourced, full coverage exposes Point B ON return and delta', () => {
  const record = normalizePointBReplay({record: {
    mode: 'observed', sourceClass: 'observed', policyVersion: 'point-b-research-v2',
    result: {
      coverage: {expected: 2, observed: 2, simulated: 0, missing: 0, status: 'ON'},
      off: {net: 1.25}, on: {net: 2.5}, difference: 1.25,
    },
  }});
  assert.equal(record.status, 'ON');
  assert.equal(record.on.netPct, 2.5);
  assert.equal(record.differencePctPoints, 1.25);
  assert.equal(pointBSourceLabel(record), '장전 실측 · 커버리지 확인');
});

test('verified bridge proof can expose ON only with complete observed coverage', () => {
  const record = normalizePointBReplay({
    contractVersion: 'point-b-replay-result-v1', onEligibility: 'VERIFIED_OBSERVED',
    sourceProof: {
      '2026-12-07': {status: 'VERIFIED_OBSERVED', packetRecordId: 'packet:one'},
      '2026-12-08': {status: 'VERIFIED_OBSERVED', packetRecordId: 'packet:two'},
    },
    coverage: {status: 'ON', expected: 2, observed: 2, simulated: 0, missing: 0},
    off: {net: 1}, on: {net: 2.5}, difference: 1.5,
  });
  assert.equal(record.mode, 'observed');
  assert.equal(record.sourceClass, 'observed');
  assert.equal(record.status, 'ON');
  assert.equal(record.on.netPct, 2.5);
  assert.equal(record.differencePctPoints, 1.5);
});

test('Point B reads by selection and explicit replay sends only reconstructable stored inputs', async () => {
  const calls = [];
  const stored = {
    contractVersion: 'point-b-replay-result-v1', resultId: 'result:fixture', ticker: '010060',
    datasetId: 'a'.repeat(64), policyVersion: 'point-b-research-v2',
    scope: 'validation', stress: true,
    coverage: {status: 'SYNTHETIC', expected: 1, observed: 0, simulated: 1, missing: 0},
    off: {net: 0}, on: {net: 9}, difference: 9,
    sourceProof: {'2026-12-08': {
      status: 'SYNTHETIC_FIXTURE', packetRecordId: 'packet:fixture', attestationId: 'proof:fixture',
    }},
  };
  const controller = createPointBReplayController(async (path, options) => {
    calls.push({path, options});
    return response(stored);
  });
  const read = await controller.read({scope: 'validation', stress: true});
  assert.equal(read.record.status, 'SYNTHETIC');
  assert.equal(read.record.id, 'result:fixture');
  assert.equal(read.record.persisted, true);
  assert.equal(read.record.packetId, 'packet:fixture');
  assert.equal(read.record.daily[0].status, 'SYNTHETIC');
  assert.equal(read.record.daily[0].packetId, 'packet:fixture');
  assert.equal(read.record.on.netPct, null);
  assert.equal(calls[0].path, 'point-b-replay?scope=validation&stress=true');
  assert.equal(calls[0].options, undefined);
  const replay = await controller.replay({scope: 'validation', stress: true});
  assert.equal(replay.record.persisted, false);
  assert.equal(calls[1].path, 'point-b-replay');
  assert.equal(calls[1].options.method, 'POST');
  assert.deepEqual(JSON.parse(calls[1].options.body), {
    contractVersion: 'point-b-bridge-v1', ticker: '010060', datasetId: 'a'.repeat(64),
    policyVersion: 'point-b-research-v2', scope: 'validation', stress: true,
    artifacts: {'2026-12-08': {packetId: 'packet:fixture', attestationId: 'proof:fixture'}},
  });
});

test('Point B replay blocks when no saved result or exact artifact references are available', async () => {
  const calls = [];
  const controller = createPointBReplayController(async (path, options) => {
    calls.push({path, options});
    return response({
      contractVersion: 'point-b-replay-result-v1', resultId: 'result:fixture', ticker: '010060',
      datasetId: 'a'.repeat(64), policyVersion: 'point-b-research-v2',
      scope: 'validation', stress: false,
      coverage: {status: 'UNVERIFIED', expected: 1, observed: 0, simulated: 0, missing: 1},
      off: {net: 0}, on: {net: 99}, difference: 99,
      sourceProof: {'2026-12-08': {status: 'UNVERIFIED', reason: 'MISSING_SOURCE_ATTESTATION'}},
    });
  });
  const beforeRead = await controller.replay({scope: 'validation', stress: false});
  assert.equal(beforeRead.blocked, true);
  assert.equal(calls.length, 0);
  await controller.read({scope: 'validation', stress: false});
  const blocked = await controller.replay({scope: 'validation', stress: false});
  assert.equal(blocked.blocked, true);
  assert.match(blocked.error.message, /원래 packet·attestation 참조/);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].options, undefined);
});

test('a late Point B read response cannot replace the newer selection; failed reads can retry', async () => {
  let finishOld;
  let reads = 0;
  const states = [];
  const controller = createPointBReplayController(async () => {
    reads++;
    if (reads === 1) return new Promise(resolve => { finishOld = resolve; });
    if (reads === 3) throw new Error('offline');
    return response({record: {
      id: 'newer', mode: 'observed', sourceClass: 'observed',
      result: {coverage: {status: 'ON', expected: 1, observed: 1, simulated: 0, missing: 0},
        off: {net: 0}, on: {net: 1}, difference: 1},
    }});
  }, state => states.push(state));
  const oldRequest = controller.read({scope: 'all'});
  const current = await controller.read({scope: 'validation'});
  finishOld(response({record: {id: 'older', mode: 'retrospective', sourceClass: 'restored',
    result: {coverage: {status: 'ON', expected: 1, observed: 1, simulated: 0, missing: 0},
      off: {net: 0}, on: {net: 99}, difference: 99}}}));
  assert.equal((await oldRequest).stale, true);
  assert.equal(current.record.id, 'newer');
  assert.equal(states.at(-1).record.id, 'newer');
  const failed = await controller.read();
  assert.match(failed.error.message, /offline/);
  const retried = await controller.read();
  assert.equal(retried.record.id, 'newer');
  assert.equal(states.some(state => state.state === 'error'), true);
});
