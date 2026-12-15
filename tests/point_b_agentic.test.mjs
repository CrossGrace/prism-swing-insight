import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compare } from '../tools/point_b_agentic.mjs';
export function fixture(date) {
  const at = (t) => date + 'T08:' + t + '+09:00',
    t = at('35:00');
  const opinion = { action: 'ALLOW', rationale: 'synthetic', evidence_ids: ['macro:X', 'company:company'] };
  return {
    source: 'synthetic',
    asOf: at('45:00'),
    macro: {
      phase: 'preopen',
      report_date: date,
      captured_at: t,
      available_at: t,
      indicators: [{ id: 'X', observedAt: t, availableAt: t, value: 1, status: 'current', label: 'fixture' }],
    },
    company: {
      ticker: '010060',
      phase: 'preopen',
      report_date: date,
      collected_at: t,
      sections: [{ id: 'company', summary: 'fixture' }],
    },
    a1: {
      sent: at('45:00'),
      completed: at('45:06'),
      text: JSON.stringify({ ...opinion, market: 'test', company: 'test', sector: 'test' }),
    },
    l4: {
      sent: at('45:07'),
      completed: at('45:14'),
      text: JSON.stringify({
        ...opinion,
        weights: [31, 29, 10, 10, 10, 10, 0],
        entryFactor: 1,
        spacingFactor: 1.2,
        targetFactors: [0.95, 1, 1.05],
      }),
    },
  };
}
const day = '2026-12-07';
const bar = (minute, low = 90000, high = 130000) => ({
  minute,
  open: 100000,
  high,
  low,
  close: 100000,
  volume: 100,
});
const session = { date: day, priorCompleteClose: 100000, bars: [bar(539), bar(540), bar(541, 99000)] };
const response = (packet, patch) => {
  packet.text = JSON.stringify({ ...JSON.parse(packet.text), ...patch });
};
const check = (packet, s = session) => compare([s], { [day]: packet });

test('synthetic A1 to L4 to cash ledger: no early fill or same-minute profit', async () => {
  const { audit, off, on } = await check(fixture(day));
  assert.equal(audit[0].a.version, 'A1-v2');
  assert.match(audit[0].plan.version, /^L4-v3:/);
  assert.equal(audit[0].status, 'ALLOW');
  assert.equal(on.net, null);
  assert.equal(on.orders.length, 6);
  assert.deepEqual(
    on.orders.map((o) => o.weight),
    [31, 29, 10, 10, 10, 10],
  );
  assert.equal(on.orders[1].limit, 91000);
  assert.equal(off.orders[1].limit, 91500);
  for (const ledger of [off, on]) {
    assert.deepEqual(
      ledger.events.map((e) => e.minute),
      [540, 541, 541, 541],
    );
    assert.equal(ledger.events[0].price, 92000);
    assert.equal(ledger.orders[1].status, 'CANCELLED_EXIT');
  }
  assert.equal(on.events[0].qty, 33);
  assert.equal(on.events[1].price, 98500);
  assert.equal(off.events[1].price, 98500);
  assert.notEqual(on.events.at(-1).price, off.events.at(-1).price);
  assert.equal(on.events[0].cash, 10000000 - 33 * 92000 * (1 + 0.001 + 0.002));
});

for (const role of ['a1', 'l4']) {
  for (const action of ['WAIT', 'AVOID'])
    test(role + ' ' + action + ' blocks buys', async () => {
      const f = fixture(day);
      response(f[role], { action });
      const r = await check(f);
      assert.equal(r.audit[0].status, action);
      assert.equal(r.on.orders.length, 0);
    });
}
for (const [name, status, mutate] of [
  ['unbound record', 'UNVERIFIED', (f) => (f.source = 'observed')],
  ['missing', 'UNVERIFIED', (f) => delete f.macro],
  ['late', 'INVALID_TIME', (f) => (f.company.phase = 'late')],
  ['reconstruction', 'INVALID_TIME', (f) => (f.macro.reconstructed = true)],
  ['future', 'INVALID_TIME', (f) => (f.macro.indicators[0].availableAt = day + 'T09:30:00+09:00')],
  ['wrong date', 'INVALID_TIME', (f) => (f.company.report_date = '2026-12-08')],
  ['reversed', 'INVALID_TIME', (f) => (f.l4.sent = f.asOf)],
  [
    'deadline',
    'TIMEOUT',
    (f) => {
      f.l4.sent = day + 'T08:49:55+09:00';
      f.l4.completed = day + 'T08:50:00+09:00';
    },
  ],
  ['timeout', 'TIMEOUT', (f) => (f.a1.completed = day + 'T08:45:46+09:00')],
  ['missing reply', 'MISSING_RESPONSE', (f) => delete f.l4],
  ['bad JSON', 'INVALID_JSON', (f) => (f.l4.text = '{')],
  ['bad A1', 'INVALID_JSON', (f) => (f.a1.text = 'null')],
  ['unknown reference', 'INVALID_OPINION', (f) => response(f.a1, { evidence_ids: ['missing'] })],
  ['seventh', 'INVALID_OPINION', (f) => response(f.l4, { weights: [34, 25, 10, 10, 10, 10, 1] })],
  ['oversize', 'INVALID_OPINION', (f) => response(f.l4, { weights: [44, 16, 10, 10, 10, 10, 0] })],
  ['factor', 'INVALID_OPINION', (f) => response(f.l4, { spacingFactor: 1.26 })],
  ['descending targets', 'INVALID_OPINION', (f) => response(f.l4, { targetFactors: [1.25, 0.75, 1] })],
  ['extra order', 'INVALID_JSON', (f) => response(f.l4, { limit: 1 })],
]) {
  test(name + ' fails closed', async () => {
    const f = fixture(day);
    mutate(f);
    const r = await check(f);
    assert.equal(r.audit[0].status, status);
    assert.equal(r.on.orders.length, 0);
    assert.equal(r.on.net, null);
    assert.equal(r.difference, null);
    assert.equal(r.off.orders.length, 6);
  });
}
test('prefix invariant under future mutation and truncation', async () => {
  const f = fixture(day);
  const orders = async (bars) =>
    (await check(f, { ...session, bars })).on.orders.map(({ status, ...order }) => order);
  const original = await orders(session.bars);
  assert.deepEqual(await orders([bar(540, 1, 200000)]), original);
  assert.deepEqual(await orders([bar(540, 100000), bar(541, 500)]), original);
  assert.equal((await check(f, { ...session, priorCompleteClose: null })).on.orders.length, 0);
});
test('one sequential fill per liquid minute, fixed six tranches and cash cap', async () => {
  const bars = Array.from({ length: 8 }, (_, i) => bar(540 + i, 88000, 100000));
  bars[0].volume = 0;
  const { on } = await check(fixture(day), { ...session, bars });
  assert.deepEqual(
    on.events.filter((e) => e.side === 'buy').map((e) => e.minute),
    [541, 542, 543, 544, 545, 546],
  );
  assert(on.events.every((e) => e.cash >= 0));
});
test('unverified day cannot add to holdings, risk exits retained', async () => {
  const days = [
    { ...session, bars: [bar(540)] },
    { ...session, date: '2026-12-08', bars: [bar(540)] },
  ];
  const { on, audit } = await compare(days, { [day]: fixture(day) });
  assert.equal(audit[1].status, 'UNVERIFIED');
  assert.equal(on.events.filter((e) => e.side === 'buy').length, 1);
  assert.equal(on.completed, 1);
  assert.equal(on.net, null);
});

import { main as runPointBCommand } from '../tools/point_b_agentic_cli.mjs';
import {
  canonicalJson, createPointBRecordStore, POINT_B_BRIDGE_VERSION,
  POINT_B_POLICY_V2, POINT_B_PROOF_VERSION, runPointBReplayRequest,
  sha256, sourceProofDigest,
} from '../tools/point_b_record_store.mjs';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

function hashOnlyObservedPacket(date) {
  const at = (time) => date + 'T' + time + '+09:00';
  const snapshotCore = {
    contractVersion: 'agentic-v1', snapshotId: 'preopen:010060:' + date,
    ticker: '010060', tradeDate: date, source: 'observed', origin: 'direct_capture',
    asOf: at('08:00:00'), capturedAt: at('07:59:00'), availableAt: at('08:00:00'),
    evidence: [{ id: 'macro:fixture', kind: 'official_macro', availableAt: at('07:58:00'), sha256: 'c'.repeat(64) }],
  };
  const sourceSnapshot = {
    ...snapshotCore, contentSha256: sha256(canonicalJson(snapshotCore)),
  };
  const packetCore = {
    contractVersion: 'agentic-v1', packetId: 'packet:' + sourceSnapshot.snapshotId,
    ticker: '010060', tradeDate: date, sourceClass: 'observed',
    snapshotId: sourceSnapshot.snapshotId, snapshotSha256: sourceSnapshot.contentSha256,
    asOf: sourceSnapshot.asOf, generatedAt: at('08:00:01'), evidenceIds: ['macro:fixture'],
  };
  const packetRecord = {
    ...packetCore, contentSha256: sha256(canonicalJson(packetCore)),
  };
  const packet = fixture(date);
  packet.source = 'observed';
  packet.policyVersion = POINT_B_POLICY_V2;
  packet.providerOrigin = 'direct_provider';
  packet.snapshot = sourceSnapshot;
  packet.packetRecord = packetRecord;
  return { packet, sourceSnapshot, packetRecord };
}

test('hash-matching local records cannot promote unproven observed provenance', async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'point-b-agentic-'));
  const storage = join(workspace, 'storage');
  await mkdir(storage, { recursive: true });
  t.after(() => rm(workspace, { recursive: true, force: true }));

  const records = createPointBRecordStore({ root: storage });
  const dataset = {
    version: 1, ticker: '010060', validationStart: day,
    sessions: [
      ['2026-12-04', [
        ['090000', 100000, 101000, 99000, 100000, 100],
        ['151900', 100000, 101000, 99000, 100000, 100],
      ]],
      [day, [
        ['090000', 100000, 101000, 99000, 100000, 100],
        ['151900', 100000, 101000, 99000, 100000, 100],
      ]],
    ],
  };
  const datasetId = sha256(JSON.stringify(dataset));
  const packetId = 'packet:hash-only-20261207';
  const attestationId = 'proof:hash-only-20261207';
  const { packet, sourceSnapshot, packetRecord } = hashOnlyObservedPacket(day);
  const proof = {
    contractVersion: POINT_B_PROOF_VERSION, classification: 'observed',
    policyVersion: POINT_B_POLICY_V2, tradeDate: day, packetRecordId: packetId,
    datasetId, datasetSha256: datasetId,
    recordSha256: sha256(canonicalJson(packet)),
    snapshotId: sourceSnapshot.snapshotId, snapshotSha256: sourceSnapshot.contentSha256,
    packetId: packetRecord.packetId, packetSha256: packetRecord.contentSha256,
    a1: { version: 'A1-v2', mode: 'observed', rowSha256: 'a'.repeat(64) },
    l4: { version: 'L4-v3:' + 'd'.repeat(64), mode: 'observed', rowSha256: 'b'.repeat(64) },
  };
  proof.attestationSha256 = sourceProofDigest(proof);
  assert.equal(proof.recordSha256, sha256(canonicalJson(packet)));
  assert.equal(proof.attestationSha256, sourceProofDigest(proof));
  await records.put('packet', packetId, packet);
  await records.put('attestation', attestationId, proof);

  const result = await runPointBReplayRequest({
    contractVersion: POINT_B_BRIDGE_VERSION, ticker: '010060', datasetId,
    policyVersion: POINT_B_POLICY_V2, scope: 'validation', stress: false,
    artifacts: { [day]: { packetId, attestationId } },
  }, {
    root: storage, recordStore: records,
    loadDataset: async () => dataset,
    store: async () => [],
  });
  assert.equal(result.sourceProof[day].status, 'UNVERIFIED');
  // Without an attested decision there is no verified cutoff for export.
  assert.equal(result.sourceProof[day].reason, 'S3_RECORD_MISSING');
  assert.equal(result.onEligibility, 'UNVERIFIED');
  assert.equal(result.on.net, null);
  assert.equal(result.difference, null);

});

test('legacy CLI capture and folder replay calls fail closed', async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'point-b-agentic-cli-'));
  const storage = join(workspace, 'storage');
  await mkdir(storage, { recursive: true });
  t.after(() => rm(workspace, { recursive: true, force: true }));

  for (const args of [
    ['capture', 'input.json', 'folder', '--live-preopen'],
    ['replay', 'dataset.json', 'folder'],
  ]) {
    await assert.rejects(runPointBCommand(args, { root: storage }), error => error.code === 'USAGE');
  }
});
