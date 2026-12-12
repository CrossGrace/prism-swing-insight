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

import { captureFile, replayFiles } from '../tools/point_b_agentic_cli.mjs';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const snapshot = {
  version: 1,
  ticker: '010060',
  validationStart: day,
  sessions: [
    [
      '2026-12-04',
      [
        ['090000', 100000, 100000, 100000, 100000, 1],
        ['151900', 100000, 100000, 100000, 100000, 1],
      ],
    ],
    [
      day,
      [
        ['090000', 100000, 130000, 90000, 100000, 100],
        ['090100', 100000, 130000, 99000, 100000, 100],
      ],
    ],
  ],
};
async function setup(t) {
  const folder = await mkdtemp(join(tmpdir(), 'point-b-test-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const input = fixture(day);
  const calls = [];
  const clock = () => Date.parse(input.asOf) + calls.length * 6000;
  const transport = async (url, opts) => {
    const body = JSON.parse(opts.body);
    calls.push({ url, body });
    const reply = calls.length === 1 ? input.a1 : input.l4;
    return Response.json({
      status: 'completed',
      output: [{ content: [{ type: 'output_text', text: reply.text }] }],
    });
  };
  return {
    folder,
    input,
    calls,
    options: { key: 'test-only-placeholder', clock, transport },
    file: join(folder, 'point-b-' + day + '.json'),
  };
}
test('mocked observed contract: capture, persist, offline ON and tamper detection', async (t) => {
  const { folder, input, calls, options, file } = await setup(t);
  input.macro.available_at = '2026-12-06 23:35:00+00';
  input.macro.executive_summary = { generatedAt: 'late' };
  input.macro.indicators.push({ id: 'missing', status: 'missing' });
  const result = await captureFile(
    { source: 'observed', macro: input.macro, company: input.company },
    folder,
    options,
  );
  assert.equal(result.status, 'ALLOW');
  assert.equal(calls.length, 2);
  assert(calls.every((r) => r.url === 'https://api.openai.com/v1/responses'));
  assert.equal(JSON.parse(calls[1].body.input).agentIntelligence.action, 'ALLOW');
  assert.match(calls[1].body.instructions, /7차 비중은 반드시 0/);
  const persisted = await readFile(file, 'utf8');
  assert(!persisted.includes(options.key));
  const packet = JSON.parse(persisted);
  assert.match(packet.l4.requestSha256, /^[0-9a-f]{64}$/);
  assert.equal((await captureFile(input, folder, options)).status, 'ALREADY_RECORDED');
  const report = await replayFiles(snapshot, folder, { scope: 'validation' });
  assert.equal(report.coverage.status, 'ON');
  assert.equal(report.daily[0].fills, 1);
  assert.equal(report.on.orders, 6);
  assert(Number.isFinite(report.on.netPct));
  assert.notEqual(report.differencePctPoints, 0);
  const mixed = await replayFiles(snapshot, folder);
  assert.equal(mixed.coverage.status, 'PARTIAL');
  assert.equal(mixed.on.netPct, null);
  assert.equal(mixed.daily[0].status, 'UNVERIFIED');
  assert.equal(mixed.daily[1].fills, 1);
  const original = packet.l4.text;
  packet.l4.text = original.replace('ALLOW', 'AVOID');
  await writeFile(file, JSON.stringify(packet));
  assert.equal((await replayFiles(snapshot, folder)).coverage.status, 'UNVERIFIED');
  packet.l4.text = original;
  packet.macro.indicators[0].value = 8;
  await writeFile(file, JSON.stringify(packet));
  assert.equal((await replayFiles(snapshot, folder)).on.orders, 0);
  await writeFile(file, '{');
  assert.equal((await replayFiles(snapshot, folder)).daily[1].status, 'INVALID_JSON');
  assert.equal(calls.length, 2);
});
test('capture rejects late inputs before network and never retries failed calls', async (t) => {
  const { folder, input, calls, options } = await setup(t);
  assert.equal((await captureFile(input, folder, options)).status, 'UNVERIFIED');
  input.source = 'observed';
  input.company.phase = 'late';
  assert.equal((await captureFile(input, folder, options)).status, 'INVALID_TIME');
  input.company.phase = 'preopen';
  const late = () => Date.parse(day + 'T08:50:00+09:00');
  assert.equal((await captureFile(input, folder, { ...options, clock: late })).status, 'INVALID_TIME');
  assert.equal(calls.length, 0);
  let attempts = 0;
  const transport = async () => {
    attempts++;
    throw new DOMException('timeout', 'TimeoutError');
  };
  assert.equal((await captureFile(input, folder, { ...options, transport })).status, 'TIMEOUT');
  assert.equal(attempts, 1);
  assert.equal((await replayFiles(snapshot, folder)).coverage.status, 'UNVERIFIED');
});
