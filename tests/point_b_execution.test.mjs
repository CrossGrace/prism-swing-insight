import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { capturePreopen, compare } from '../tools/point_b_agentic.mjs';

const V1 = 'point-b-research-v1';
const V2 = 'point-b-research-v2';
const date = '2026-12-07';
const at = (day, time) => day + 'T' + time + '+09:00';
const digest = (text) => createHash('sha256').update(text).digest('hex');
const opinion = { action: 'ALLOW', rationale: 'synthetic', evidence_ids: ['macro:X', 'company:company'] };

function fixture(day = date) {
  const t = at(day, '08:35:00');
  return {
    source: 'synthetic',
    asOf: at(day, '08:45:00'),
    macro: {
      phase: 'preopen',
      report_date: day,
      captured_at: t,
      available_at: t,
      indicators: [{ id: 'X', observedAt: t, availableAt: t, value: 1, status: 'current', label: 'fixture' }],
    },
    company: {
      ticker: '010060',
      phase: 'preopen',
      report_date: day,
      collected_at: t,
      sections: [{ id: 'company', summary: 'fixture' }],
    },
    a1: {
      sent: at(day, '08:45:00'),
      completed: at(day, '08:45:06'),
      text: JSON.stringify({ ...opinion, market: 'test', company: 'test', sector: 'test' }),
    },
    l4: {
      sent: at(day, '08:45:07'),
      completed: at(day, '08:45:14'),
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

function bar(minute, { open = 100000, high = 130000, low = 90000, close = 100000, volume = 100 } = {}) {
  return { minute, open, high, low, close, volume };
}

function baselineSession(day = date) {
  return {
    date: day,
    priorCompleteClose: 100000,
    bars: [bar(539), bar(540, { low: 90000 }), bar(541, { low: 99000 })],
  };
}

const observedArtifacts = JSON.parse(
  readFileSync(new URL('./fixtures/agentic-v1/valid-observed-artifacts.json', import.meta.url), 'utf8'),
);

function observedPacket(day = '2026-12-11') {
  const packet = fixture(day);
  packet.source = 'observed';
  packet.policyVersion = V2;
  packet.providerOrigin = 'direct_provider';
  packet.macro.captured_at = at(day, '07:55:00');
  packet.macro.available_at = at(day, '07:58:00');
  packet.macro.indicators[0].observedAt = at(day, '07:55:00');
  packet.macro.indicators[0].availableAt = at(day, '07:58:00');
  packet.company.collected_at = at(day, '07:59:00');
  packet.snapshot = {
    ...structuredClone(observedArtifacts.snapshot),
    tradeDate: day,
    asOf: at(day, '08:00:00'),
    capturedAt: at(day, '07:59:00'),
    availableAt: at(day, '08:00:00'),
    evidence: observedArtifacts.snapshot.evidence.map((item) => ({
      ...item,
      availableAt: at(day, '07:58:00'),
    })),
  };
  packet.packetRecord = {
    ...structuredClone(observedArtifacts.packet),
    tradeDate: day,
    asOf: at(day, '08:00:00'),
    generatedAt: at(day, '08:00:01'),
  };
  packet.a1.requestSha256 = 'e'.repeat(64);
  packet.a1.responseSha256 = digest(packet.a1.text);
  packet.l4.requestSha256 = 'f'.repeat(64);
  packet.l4.responseSha256 = digest(packet.l4.text);
  return packet;
}

test('legacy baseline and stress figures stay fixed across the new version selector', async () => {
  const session = baselineSession();
  const input = { [date]: fixture(date) };
  const base = await compare([session], input);
  const explicitLegacy = await compare([session], input, { policyVersion: V1 });
  const strengthened = await compare([session], input, { stress: true, policyVersion: V1 });
  const newBase = await compare([session], input, { policyVersion: V2 });
  const inferredNewBase = await compare([session], { [date]: { ...fixture(date), policyVersion: V2 } });
  const newStrengthened = await compare([session], input, { stress: true, policyVersion: V2 });

  assert.deepEqual(explicitLegacy, base);
  assert.deepEqual(newBase.off, base.off);
  assert.deepEqual(newBase.on, base.on);
  assert.deepEqual(inferredNewBase, newBase);
  assert.deepEqual(newStrengthened.off, strengthened.off);
  assert.deepEqual(newStrengthened.on, strengthened.on);
  assert.equal(base.coverage.status, 'SYNTHETIC');
  assert.equal(base.on.net, null);
  assert.equal(base.difference, null);
  assert.deepEqual(base.off.orders.map((order) => order.weight), [35, 25, 10, 10, 10, 10]);
  assert.deepEqual(base.off.orders.map((order) => order.limit), [92000, 91500, 91000, 90500, 90000, 89500]);
  assert.deepEqual(base.off.events.filter((event) => event.side === 'sell').map((event) => [event.price, event.qty]), [
    [98500, 13],
    [101500, 12],
    [104000, 12],
  ]);
  assert.deepEqual(base.on.orders.map((order) => order.weight), [31, 29, 10, 10, 10, 10]);
  assert.equal(base.on.orders[0].limit, 92000);
  assert.equal(base.on.orders[1].limit, 91000);
  assert.equal(base.on.orders[1].status, 'CANCELLED_EXIT');
  assert.equal(base.on.events[0].qty, 33);
  assert.equal(base.on.events[1].price, 98500);
  assert.ok(Math.abs(base.off.net - 3.135555) < 1e-9);
  assert.equal(base.on.events.at(-1).cash, 10293117);
  assert.ok(Math.abs(strengthened.off.net - 2.992545) < 1e-9);
  assert.equal(strengthened.on.events.at(-1).cash, 10280335);
});

test('v2 defers zero-volume STOP and fills at the next liquid bar open when it gaps below stop', async () => {
  const entryLimits = [92000, 91000, 90500, 90000, 89500, 89000];
  const bars = entryLimits.map((limit, index) =>
    bar(540 + index, { low: limit * 0.998, high: 100000 }),
  );
  bars.push(
    bar(546, { open: 90000, high: 100000, low: 78000, close: 78000, volume: 0 }),
    bar(547, { open: 80000, high: 82000, low: 75000, close: 79000, volume: 100 }),
  );
  const session = { date, priorCompleteClose: 100000, bars };
  const input = { [date]: fixture(date) };
  const legacy = await compare([session], input, { policyVersion: V1 });
  const current = await compare([session], input, { policyVersion: V2 });
  const legacyStop = legacy.on.events.find((event) => event.reason === 'STOP');
  const currentStop = current.on.events.find((event) => event.reason === 'STOP');

  assert.equal(legacyStop.minute, 546);
  assert.equal(currentStop.minute, 547);
  assert.equal(currentStop.price, 80000);
  assert.equal(current.on.completed, 1);
  assert.equal(current.on.events.filter((event) => event.side === 'buy').length, 6);
  assert.equal(current.on.events.some((event) => event.side === 'sell' && event.minute === 546), false);
  assert.deepEqual(
    current.on.signals.map(({ minute, status, fillMinute, fillPrice }) => ({
      minute,
      status,
      fillMinute,
      fillPrice,
    })),
    [{ minute: 546, status: 'FILLED', fillMinute: 547, fillPrice: 80000 }],
  );
  assert.equal(current.on.net, null);
  assert.equal(current.difference, null);
  assert.deepEqual(current.off, legacy.off);

  const pendingOnly = await compare(
    [{ date, priorCompleteClose: 100000, bars: bars.slice(0, 7) }],
    input,
    { policyVersion: V2 },
  );
  assert.equal(pendingOnly.on.completed, 0);
  assert.equal(pendingOnly.on.events.some((event) => event.side === 'sell'), false);
  assert.equal(pendingOnly.on.signals[0].status, 'PENDING_VOLUME');
  assert.equal(pendingOnly.on.net, null);

  const gapUpBars = [...bars];
  gapUpBars[7] = bar(547, { open: 90000, high: 92000, low: 89000, close: 91000, volume: 100 });
  const gapUp = await compare(
    [{ date, priorCompleteClose: 100000, bars: gapUpBars }],
    input,
    { policyVersion: V2 },
  );
  assert.equal(gapUp.on.events.find((event) => event.reason === 'STOP').minute, 547);
  assert.equal(gapUp.on.events.find((event) => event.reason === 'STOP').price, legacyStop.price);
  assert.deepEqual(current.on.orders, legacy.on.orders);
});

test('v2 still blocks profit on a buy candle and limits to one ladder stage per liquid minute', async () => {
  const firstBuy = await compare(
    [{ date, priorCompleteClose: 100000, bars: [bar(540, { high: 200000, low: 90000 })] }],
    { [date]: fixture(date) },
    { policyVersion: V2 },
  );
  assert.deepEqual(
    firstBuy.on.events.map(({ minute, side }) => [minute, side]),
    [[540, 'buy']],
  );

  const bars = Array.from({ length: 8 }, (_, index) =>
    bar(540 + index, { high: 100000, low: 88000 }),
  );
  bars[0].volume = 0;
  const run = await compare(
    [{ date, priorCompleteClose: 100000, bars }],
    { [date]: fixture(date) },
    { policyVersion: V2 },
  );
  assert.deepEqual(
    run.on.events.filter((event) => event.side === 'buy').map((event) => event.minute),
    [541, 542, 543, 544, 545, 546],
  );
  assert(run.on.events.find((event) => event.side === 'sell').minute > 546);
});

test('v2 WAIT blocks added orders but keeps exits active for existing holdings', async () => {
  const firstDate = '2026-12-07';
  const secondDate = '2026-12-08';
  const waiting = fixture(secondDate);
  waiting.a1.text = JSON.stringify({ ...JSON.parse(waiting.a1.text), action: 'WAIT' });
  waiting.l4.text = JSON.stringify({ ...JSON.parse(waiting.l4.text), action: 'WAIT' });
  const result = await compare(
    [
      {
        date: firstDate,
        priorCompleteClose: 100000,
        bars: [bar(540, { high: 93000, low: 90000, close: 92000 })],
      },
      {
        date: secondDate,
        priorCompleteClose: 92000,
        bars: [bar(540, { high: 130000, low: 90000, close: 100000 })],
      },
    ],
    { [firstDate]: fixture(firstDate), [secondDate]: waiting },
    { policyVersion: V2 },
  );
  assert.equal(result.audit[1].status, 'WAIT');
  assert.equal(result.on.orders.filter((order) => order.date === secondDate).length, 0);
  assert.equal(result.on.events.filter((event) => event.date === secondDate && event.side === 'buy').length, 0);
  assert(result.on.events.some((event) => event.date === secondDate && event.side === 'sell'));
});

test('v2 does not invent the 15:19 time exit when that bar is missing', async () => {
  const dates = ['2026-12-07', '2026-12-08', '2026-12-09'];
  const days = [
    {
      date: dates[0],
      priorCompleteClose: 100000,
      bars: [bar(540, { high: 93000, low: 90000, close: 92000 })],
    },
    {
      date: dates[1],
      priorCompleteClose: 92000,
      bars: [bar(540, { high: 94000, low: 92000, close: 93000 })],
    },
    {
      date: dates[2],
      priorCompleteClose: 93000,
      bars: [bar(540, { high: 94000, low: 92000, close: 93000 }), bar(918, { high: 94000, low: 92000, close: 93000 })],
    },
  ];
  const result = await compare(
    days,
    { [dates[0]]: fixture(dates[0]) },
    { policyVersion: V2 },
  );
  assert.equal(result.on.completed, 0);
  assert.equal(result.on.events.some((event) => event.reason === 'TIME'), false);
  assert.equal(result.on.net, null);
  assert.equal(result.difference, null);

  days[2].bars.push(bar(919, { high: 94000, low: 92000, close: 93000 }));
  const withClose = await compare(
    days,
    { [dates[0]]: fixture(dates[0]) },
    { policyVersion: V2 },
  );
  assert.equal(withClose.on.completed, 1);
  assert.equal(withClose.on.events.some((event) => event.reason === 'TIME' && event.minute === 919), true);
});

for (const role of ['a1', 'l4']) {
  for (const action of ['WAIT', 'AVOID']) {
    test('v2 ' + role + ' ' + action + ' blocks new and additional buys', async () => {
      const input = fixture(date);
      input[role].text = JSON.stringify({ ...JSON.parse(input[role].text), action });
      const result = await compare(
        [{ date, priorCompleteClose: 100000, bars: [bar(540), bar(541)] }],
        { [date]: input },
        { policyVersion: V2 },
      );
      assert.equal(result.audit[0].status, action);
      assert.equal(result.on.orders.length, 0);
      assert.equal(result.on.events.filter((event) => event.side === 'buy').length, 0);
    });
  }
}

test('v2 requires C0 observed snapshot and packet lineage; hash-only, restored, missing, and synthetic stays ineligible', async () => {
  const session = baselineSession('2026-12-11');
  const hashOnly = fixture('2026-12-11');
  hashOnly.source = 'observed';
  hashOnly.a1.requestSha256 = 'e'.repeat(64);
  hashOnly.a1.responseSha256 = digest(hashOnly.a1.text);
  hashOnly.l4.requestSha256 = 'f'.repeat(64);
  hashOnly.l4.responseSha256 = digest(hashOnly.l4.text);

  const hashOnlyResult = await compare(
    [session],
    { [session.date]: hashOnly },
    { policyVersion: V2 },
  );
  assert.equal(hashOnlyResult.audit[0].status, 'UNVERIFIED');
  assert.equal(hashOnlyResult.coverage.status, 'UNVERIFIED');
  assert.equal(hashOnlyResult.on.net, null);
  assert.equal(hashOnlyResult.difference, null);

  const staleSlot = observedPacket(session.date);
  staleSlot.snapshot.asOf = at(session.date, '07:59:59');
  staleSlot.snapshot.availableAt = at(session.date, '07:59:59');
  staleSlot.packetRecord.asOf = at(session.date, '07:59:59');
  const staleSlotResult = await compare(
    [session],
    { [session.date]: staleSlot },
    { policyVersion: V2 },
  );
  assert.equal(staleSlotResult.audit[0].status, 'UNVERIFIED');
  assert.equal(staleSlotResult.on.net, null);

  const restored = observedPacket(session.date);
  restored.snapshot.origin = 'restored_archive';
  const restoredResult = await compare(
    [session],
    { [session.date]: restored },
    { policyVersion: V2 },
  );
  assert.equal(restoredResult.audit[0].status, 'UNVERIFIED');
  assert.equal(restoredResult.coverage.observed, 0);
  assert.equal(restoredResult.on.net, null);
  assert.equal(restoredResult.difference, null);

  const syntheticResult = await compare(
    [session],
    { [session.date]: fixture(session.date) },
    { policyVersion: V2 },
  );
  assert.equal(syntheticResult.coverage.status, 'SYNTHETIC');
  assert.equal(syntheticResult.on.net, null);
  assert.equal(syntheticResult.difference, null);

  const missingResult = await compare([session], {}, { policyVersion: V2 });
  assert.equal(missingResult.coverage.status, 'UNVERIFIED');
  assert.equal(missingResult.coverage.missing, 1);
  assert.equal(missingResult.on.net, null);
  assert.equal(missingResult.difference, null);
});

test('v2 refuses mocked observed capture before transport and rejects pre-08:00 inputs', async () => {
  const input = observedPacket('2026-12-11');
  const calls = [];
  const capture = await capturePreopen(
    {
      source: 'observed',
      macro: input.macro,
      company: input.company,
      snapshot: input.snapshot,
      packetRecord: input.packetRecord,
    },
    {
      policyVersion: V2,
      key: 'fixture-only',
      clock: () => Date.parse(input.asOf),
      transport: async () => {
        calls.push('transport');
        throw new Error('mock transport must not be called');
      },
    },
  );
  assert.equal(capture.status, 'UNVERIFIED');
  assert.equal(calls.length, 0);

  let mockIndex = 0;
  const mockedLegacyCapture = await capturePreopen(
    {
      source: 'observed',
      macro: input.macro,
      company: input.company,
      snapshot: input.snapshot,
      packetRecord: input.packetRecord,
    },
    {
      key: 'fixture-only',
      clock: () => Date.parse(input.asOf),
      transport: async () => {
        const reply = mockIndex++ === 0 ? input.a1 : input.l4;
        return Response.json({
          status: 'completed',
          output: [{ content: [{ type: 'output_text', text: reply.text }] }],
        });
      },
    },
  );
  assert.equal(mockedLegacyCapture.status, 'ALLOW');
  assert.equal(mockedLegacyCapture.packet.a1.requestSha256.length, 64);
  assert.equal(mockedLegacyCapture.packet.l4.responseSha256.length, 64);
  assert.equal(mockedLegacyCapture.packet.providerOrigin, undefined);
  assert.equal(mockedLegacyCapture.packet.source, 'legacy');
  const legacy = await compare([baselineSession(input.company.report_date)],
    {[input.company.report_date]: mockedLegacyCapture.packet});
  assert.equal(legacy.audit[0].status, 'ALLOW');
  assert.equal(legacy.coverage.observed, 0);
  assert.equal(legacy.coverage.status, 'UNVERIFIED');
  const relabeled = { ...mockedLegacyCapture.packet, policyVersion: V2 };
  const relabeledResult = await compare(
    [{ date: input.company.report_date, priorCompleteClose: 100000, bars: [bar(540)] }],
    { [input.company.report_date]: relabeled },
  );
  assert.equal(relabeledResult.audit[0].status, 'UNVERIFIED');
  assert.equal(relabeledResult.on.net, null);
  assert.equal(relabeledResult.difference, null);

  const early = fixture(date);
  early.asOf = at(date, '07:59:59');
  const earlyResult = await compare(
    [{ date, priorCompleteClose: 100000, bars: [bar(540)] }],
    { [date]: early },
    { policyVersion: V2 },
  );
  assert.equal(earlyResult.audit[0].status, 'INVALID_TIME');
  assert.equal(earlyResult.on.net, null);
  assert.equal(earlyResult.difference, null);
});

test('v2 keeps the existing 45 second stage and 08:50 deadline gates', async () => {
  const slow = fixture(date);
  slow.l4.completed = at(date, '08:45:53');
  const slowResult = await compare(
    [{ date, priorCompleteClose: 100000, bars: [bar(540)] }],
    { [date]: slow },
    { policyVersion: V2 },
  );
  assert.equal(slowResult.audit[0].status, 'TIMEOUT');

  const late = fixture(date);
  late.l4.sent = at(date, '08:49:55');
  late.l4.completed = at(date, '08:50:00');
  const lateResult = await compare(
    [{ date, priorCompleteClose: 100000, bars: [bar(540)] }],
    { [date]: late },
    { policyVersion: V2 },
  );
  assert.equal(lateResult.audit[0].status, 'TIMEOUT');

  await assert.rejects(
    compare(
      [{ date, priorCompleteClose: 100000, bars: [bar(540)] }],
      { [date]: { ...fixture(date), policyVersion: V1 } },
      { policyVersion: V2 },
    ),
    /INVALID_POLICY_VERSION/,
  );
});

test('strict capture rejects noncanonical observed artifacts even with direct transport identity', async t => {
  const input = observedPacket();
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => { calls++; throw Error('fixture only'); });
  const result = await capturePreopen(input, {key:'fixture', policyVersion:V2, clock:() => Date.parse(input.asOf)});
  const fallback = await capturePreopen(input, {key:'fixture', clock:() => Date.parse(input.asOf),
    transport:async () => { calls++; throw Error('fixture only'); }});
  assert.equal(fallback.status, 'UNVERIFIED');
  assert.equal(calls, 0);
  assert.equal(result.status, 'UNVERIFIED');
  assert.equal(result.packet, undefined);
});

test('v2 synthetic replay uses the exact source cutoff without observed coverage', async () => {
  const input = fixture();
  input.asOf = at(date, '08:45:00.000123');
  input.a1.sent = at(date, '08:45:00.001');
  input.macro.available_at = '2026-12-06T23:45:00.000123Z';
  input.company.collected_at = input.asOf;
  const replay = () => compare([baselineSession()], {[date]:input}, {policyVersion:V2});
  const exact = await replay();
  assert.equal(exact.coverage.status, 'SYNTHETIC');
  assert.equal(exact.audit[0].status, 'ALLOW');
  input.macro.available_at = input.macro.available_at.replace('123', '124');
  assert.equal((await replay()).audit[0].status, 'INVALID_TIME');
});

test('KRX 2026-11-19 uses the shifted regular session before computing context, fills and exits',async()=>{
  const {prepareKrxReplay} = await import('../tools/point_b_record_store.mjs');
  const csat='2026-11-19';
  const raw=(time,price=100000)=>[time,price,price,price,price,100];
  const dataset={ticker:'010060',version:1,validationStart:'2026-11-20',sessions:[
    [csat,[raw('090000',1),raw('100000'),raw('151900'),raw('161900'),raw('163000'),raw('164000',1),raw('170000',2)]],
    ['2026-11-20',[raw('090000'),raw('151900')]],
  ]};
  const prepared=prepareKrxReplay(dataset);
  assert.deepEqual(prepared.search[0].bars.map(b=>b.minute),[600,919,979,990]);
  assert.equal(prepared.validation[0].priorCompleteClose,100000);
  const days=['2026-11-17','2026-11-18',csat].map((date,i)=>({date,priorCompleteClose:100000,
    bars:(i===2?[540,600,919,979,1000]:[540]).map(m=>bar(m,{open:92000,high:93000,close:92000,low:i?92000:90000}))}));
  const out=await compare(days,{[days[0].date]:fixture(days[0].date)},{policyVersion:V2});
  assert.equal(out.on.events.at(-1).minute,979);
  assert.equal(out.on.events.at(-1).reason,'TIME');
  const single=await compare([{date:csat,priorCompleteClose:100000,bars:[bar(540),bar(600),bar(1000)]}],
    {[csat]:fixture(csat)},{policyVersion:V2});
  assert.equal(single.on.orders[0].activeMinute,600);
  assert.deepEqual(single.on.events.map(event=>event.minute),[600]);
  assert.equal(single.on.net,null);
  assert.equal(single.on.equity,null);
});
