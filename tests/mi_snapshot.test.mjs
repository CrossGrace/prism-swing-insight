import assert from 'node:assert/strict';
import {mkdtempSync, rmSync, readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {createPrismLocalStore, closePrismLocalStores} from '../tools/prism_local_store.mjs';
import {
  runOfficialCapture, runPerplexityCapture, normalizePerplexityResults,
} from '../tools/market_intelligence_capture.mjs';
import {
  createObservedPreopenSnapshot, exportObservedPreopen,
  validatePacketV1, validateSnapshotV1,
} from '../tools/market_intelligence_preopen.mjs';
import {collectMarketIntelligenceSlot} from '../tools/collect_market_intelligence_slot.mjs';
import {
  MI_EVIDENCE, MI_RECEIPTS, MI_RUNS, MI_SNAPSHOTS, MI_SUMMARIES,
} from '../tools/market_intelligence_tables.mjs';

const date = '2026-12-10';
const session = {
  date, marketOpen: '2026-12-10T09:00:00+09:00',
  usSession: '2026-12-09', usClose: '2026-12-09T21:00:00.000Z',
};
const contract = JSON.parse(readFileSync(new URL('../docs/agentic-v1/schema.json', import.meta.url), 'utf8'));
const fixedClock = value => () => new Date(value);
const noNetwork = async () => {
  throw new Error('unexpected provider call');
};

async function withStore(t, callback) {
  const root = mkdtempSync(path.join(tmpdir(), 'prism-agentic-s1-'));
  t.after(() => {
    closePrismLocalStores();
    const resolved = path.resolve(root);
    const prefix = path.resolve(tmpdir(), 'prism-agentic-s1-');
    if (!resolved.startsWith(prefix)) throw new Error('Test database escaped its temporary directory.');
    rmSync(resolved, {recursive: true, force: true});
  });
  return callback({store: createPrismLocalStore({root}), root});
}

function searchBody({
  id = 'search-1', excerpt = 'OCI Holdings contract update',
  dateValue = date, updated = date,
} = {}) {
  return {
    id,
    results: [{
      title: 'OCI Holdings update', url: 'https://news.example.test/story?utm_source=fixture#one',
      snippet: excerpt, date: dateValue, last_updated: updated,
    }, {
      title: 'duplicate URL', url: 'https://news.example.test/story/#two',
      snippet: 'duplicate result', date: dateValue,
    }],
  };
}

function searchFetcher(body) {
  return async url => {
    assert.equal(String(url), 'https://api.perplexity.ai/search');
    return Response.json(body);
  };
}

function officialFetcher({
  failFred = false, failDart = false, dartIncomplete = false, fredValue = '4.12',
  fredRealtimeStart = '2026-12-09', dartFilingTitle = null,
} = {}) {
  return async url => {
    if (url.hostname === 'api.stlouisfed.org') {
      if (failFred) return new Response('{}', {status: 503});
      return Response.json({count: '2', observations: [
        {date: '2026-12-09', value: String(fredValue), realtime_start: fredRealtimeStart, realtime_end: '9999-12-31'},
        {date: '2026-12-08', value: '4.10', realtime_start: '2026-12-08', realtime_end: '9999-12-31'},
      ]});
    }
    assert.equal(url.hostname, 'opendart.fss.or.kr');
    if (failDart) return new Response('{}', {status: 503});
    if (dartIncomplete) return Response.json({
      status: '000', page_no: '1', page_count: '100', total_count: '101', total_page: '2', list: [],
    });
    if (dartFilingTitle) return Response.json({status: '000', list: [
      {rcept_no: '20261210000123', rcept_dt: '20261210', report_nm: dartFilingTitle},
    ]});
    return Response.json({status: '013', message: 'No data found'});
  };
}

const sourceArgs = ({store, clock, search, officialOptions = {}}) => ({
  store, session, slotHour: 8, fredKey: 'fixture-fred', dartKey: 'fixture-dart',
  dartCorpCode: '12345678', dartBeginDate: '2026-12-03', dartEndDate: date,
  indicatorIds: ['DGS10'], searchKey: 'fixture-search',
  clock, searchFetcher: searchFetcher(search), officialFetcher: officialFetcher(officialOptions),
});

function assertSchemaObject(value, name) {
  const keys = Object.keys(contract.$defs[name].properties).sort();
  assert.deepEqual(Object.keys(value).sort(), keys);
}

test('08:00 capture is blocked before the slot and a KRX holiday has no provider calls', async t => withStore(t, async ({store}) => {
  let providerCalls = 0;
  const countingFetcher = async () => {
    providerCalls++;
    return Response.json({results: []});
  };
  const earlyClock = fixedClock('2026-12-09T22:59:59.999Z');
  const earlySearch = await runPerplexityCapture({
    store, session, slotHour: 8, key: 'fixture', fetcher: countingFetcher, clock: earlyClock,
  });
  const earlyOfficial = await runOfficialCapture({
    store, session, slotHour: 8, fetcher: countingFetcher, clock: earlyClock,
  });
  assert.equal(earlySearch.status, 'before_slot');
  assert.equal(earlyOfficial.status, 'before_slot');
  assert.equal(providerCalls, 0);
  const futureUsClose = await runOfficialCapture({
    store, session: {...session, usClose: '2026-12-10T23:00:00.000Z'},
    slotHour: 8, fetcher: countingFetcher, clock: fixedClock('2026-12-09T23:02:00.000Z'),
  });
  assert.equal(futureUsClose.status, 'invalid_session');
  assert.equal(providerCalls, 0);

  const holiday = await runPerplexityCapture({
    store, session: null, slotHour: 8, key: 'fixture',
    fetcher: countingFetcher, clock: fixedClock('2026-12-12T23:00:00.000Z'),
  });
  assert.equal(holiday.status, 'skipped_holiday');
  const weekend = await runOfficialCapture({
    store, session: {...session, date: '2026-12-12', marketOpen: '2026-12-12T09:00:00+09:00'},
    slotHour: 8, fetcher: countingFetcher, clock: fixedClock('2026-12-11T23:02:00.000Z'),
  });
  assert.equal(weekend.status, 'invalid_session');
  assert.equal(providerCalls, 0);

  const before = await createObservedPreopenSnapshot({
    store, session, clock: earlyClock,
  });
  assert.equal(before.status, 'blocked');
  assert.equal(before.reason, 'before_0800_slot');
  assert.equal((await store(MI_SNAPSHOTS, {})).length, 0);
}));

test('required FRED/OpenDART/search evidence creates one immutable SnapshotV1 and PacketV1; summary failure is separate', async t => withStore(t, async ({store}) => {
  const asOf = '2026-12-09T23:02:00.000Z';
  const result = await collectMarketIntelligenceSlot({
    ...sourceArgs({store, clock: fixedClock(asOf), search: searchBody()}),
    slotHour: 8, summaryKey: 'fixture-summary', summaryPolicy: 'per_slot',
    summaryFetcher: async () => { throw new Error('model call intentionally blocked'); },
  });
  assert.equal(result.search.status, 'changed');
  assert.equal(result.official.complete, true);
  assert.equal(result.preopen.status, 'created');
  assert.equal(result.summary.status, 'failed');
  assert.equal((await store(MI_SUMMARIES, {})).length, 0);

  const snapshot = result.preopen.snapshot;
  const packet = result.preopen.packet;
  assertSchemaObject(snapshot, 'SnapshotV1');
  assertSchemaObject(packet, 'PacketV1');
  assert.equal(validateSnapshotV1(snapshot), true);
  assert.equal(validatePacketV1(packet, snapshot), true);
  assert.equal(snapshot.source, 'observed');
  assert.equal(snapshot.origin, 'direct_capture');
  assert.equal(snapshot.tradeDate, date);
  assert.equal(snapshot.capturedAt, result.search.run.started_at);
  assert.equal(snapshot.availableAt, asOf);
  assert.equal(packet.snapshotSha256, snapshot.contentSha256);
  assert.deepEqual(packet.evidenceIds, snapshot.evidence.map(item => item.id));
  assert.equal(snapshot.evidence.some(item => item.kind === 'official_macro'), true);
  assert.equal(snapshot.evidence.some(item => item.kind === 'perplexity_search'), true);
  assert.equal(snapshot.evidence.every(item => item.availableAt <= snapshot.asOf), true);

  const exported = await exportObservedPreopen(store, {date, asOf: '2026-12-09T23:04:00.000Z'});
  assert.equal(exported.status, 'ready');
  assert.equal(exported.source, 'observed');
  assert.equal(exported.macro.executive_summary, undefined);
  assert.equal(exported.company.search_response_received_at, asOf);
  assert.equal(exported.packet.packetId, packet.packetId);
  const afterDeadline = await exportObservedPreopen(store, {date, asOf: '2026-12-10T00:00:00.000Z'});
  assert.equal(afterDeadline.status, 'unavailable');
  assert.equal(afterDeadline.reason, 'after_0850_deadline');

  const storedBefore = await store(MI_SNAPSHOTS, {id: 'eq.' + snapshot.snapshotId});
  const versionsBefore = await store(MI_EVIDENCE, {});
  const retrySearch = await runPerplexityCapture({
    store, session, slotHour: 8, key: 'fixture-search', fetcher: searchFetcher(searchBody({id: 'search-retry'})),
    clock: fixedClock('2026-12-09T23:04:00.000Z'),
  });
  const retry = await createObservedPreopenSnapshot({
    store, session, slotHour: 8, searchRun: retrySearch, officialRun: result.official,
    clock: fixedClock('2026-12-09T23:04:00.000Z'),
  });
  assert.equal(retry.status, 'exists');
  assert.equal(retry.snapshot.snapshotId, snapshot.snapshotId);
  assert.equal(retry.snapshot.contentSha256, snapshot.contentSha256);
  assert.deepEqual(await store(MI_SNAPSHOTS, {id: 'eq.' + snapshot.snapshotId}), storedBefore);
  assert.deepEqual(await store(MI_EVIDENCE, {}), versionsBefore);

  const receipts = await store(MI_RECEIPTS, {});
  const searchReceipt = receipts.find(item => item.evidence_id.startsWith('PERPLEXITY_SEARCH:'));
  const searchVersion = (await store(MI_EVIDENCE, {id: 'eq.' + searchReceipt.source_version_id}))[0];
  assert.equal(searchVersion.captured_at, asOf);
  assert.equal(searchReceipt.available_at, asOf);
  assert.equal((await store(MI_RUNS, {source: 'eq.luna_summary', status: 'eq.failed'})).length, 1);
}));

test('fixture source matrix compares coverage, duplicates, discovery delay and request-cost units', async t => withStore(t, async ({root}) => {
  const dartUrl = 'https://dart.fss.or.kr/dsaf001/main.do?rcpNo=20261210000123';
  const fixtureSearch = {
    id: 'matrix-search',
    results: [
      {title: 'OCI contract filing', url: dartUrl, snippet: 'Official filing record',
        date: '2026-12-10T07:40:00+09:00'},
      {title: 'duplicate filing hit', url: dartUrl + '&utm_source=fixture#top',
        snippet: 'Repeated official filing', date: '2026-12-10T07:41:00+09:00'},
      {title: 'OCI contract story', url: 'https://news.example.test/matrix-story',
        snippet: 'OCI Holdings contract announcement',
        date: '2026-12-10T07:45:00+09:00', last_updated: '2026-12-10T07:50:00+09:00'},
    ],
  };
  const costUnits = {fredRequest: 1, opendartRequest: 1, searchRequest: 1};
  async function runMatrix(mode) {
    const store = createPrismLocalStore({root: path.join(root, mode)});
    const calls = {fred: 0, dart: 0, search: 0};
    const official = mode === 'search' ? null : await runOfficialCapture({
      store, session, slotHour: 8, fredKey: 'fixture-fred', dartKey: 'fixture-dart',
      dartCorpCode: '12345678', indicatorIds: ['DGS10'],
      fetcher: async url => {
        calls[url.hostname === 'api.stlouisfed.org' ? 'fred' : 'dart']++;
        return officialFetcher({dartFilingTitle: 'OCI contract filing'})(url);
      },
      clock: fixedClock('2026-12-09T23:02:00.000Z'),
    });
    const search = mode === 'structured' ? null : await runPerplexityCapture({
      store, session, slotHour: 8, key: 'fixture-search',
      fetcher: async url => { calls.search++; return searchFetcher(fixtureSearch)(url); },
      clock: fixedClock('2026-12-09T23:02:00.000Z'),
    });
    const evidence = [...(official?.evidence ?? []), ...(search?.evidence ?? [])];
    return {
      official, search, evidence, calls,
      cost: calls.fred * costUnits.fredRequest + calls.dart * costUnits.opendartRequest
        + calls.search * costUnits.searchRequest,
    };
  }
  const structured = await runMatrix('structured');
  const search = await runMatrix('search');
  const combined = await runMatrix('combined');
  const structuredUrls = new Set(structured.evidence.map(row => row.url));
  const searchUrls = new Set(search.evidence.map(row => row.url));
  const combinedUrls = new Set(combined.evidence.map(row => row.url));
  const expectedUrls = new Set([
    'https://fred.stlouisfed.org/series/DGS10', dartUrl,
    'https://news.example.test/matrix-story',
  ]);
  const missingStructured = [...expectedUrls].filter(url => !structuredUrls.has(url));
  const missingSearch = [...expectedUrls].filter(url => !searchUrls.has(url));
  const overlap = [...structuredUrls].filter(url => searchUrls.has(url));
  const news = search.evidence.find(row => row.url === 'https://news.example.test/matrix-story');
  const discoveryDelayMinutes = (Date.parse(news.available_at) - Date.parse(news.published_at)) / 60_000;

  assert.equal(structured.cost, 2);
  assert.equal(search.cost, 1);
  assert.equal(combined.cost, 3);
  assert.deepEqual(missingStructured, ['https://news.example.test/matrix-story']);
  assert.deepEqual(missingSearch, ['https://fred.stlouisfed.org/series/DGS10']);
  assert.deepEqual([...expectedUrls].filter(url => !combinedUrls.has(url)), []);
  assert.equal(structured.evidence.length, 2);
  assert.equal(search.evidence.length, 2);
  assert.equal(fixtureSearch.results.length - search.evidence.length, 1);
  assert.deepEqual(overlap, [dartUrl]);
  assert.equal(discoveryDelayMinutes, 17);
  assert.equal(combined.evidence.filter(row => row.url === dartUrl).length, 2);
}));

test('required source failure blocks the snapshot while preserving successful source evidence', async t => withStore(t, async ({store}) => {
  const result = await collectMarketIntelligenceSlot({
    ...sourceArgs({
      store, clock: fixedClock('2026-12-09T23:02:00.000Z'), search: searchBody(),
      officialOptions: {failDart: true},
    }),
    slotHour: 8,
  });
  assert.equal(result.search.status, 'changed');
  assert.equal(result.official.complete, false);
  assert.equal(result.official.dart_status, 'failed');
  assert.equal(result.preopen.status, 'blocked');
  assert.equal(result.preopen.reason, 'source_failure_or_incomplete');
  assert.equal((await store(MI_SNAPSHOTS, {})).length, 0);
  assert.equal((await store(MI_EVIDENCE, {kind: 'eq.official_macro'})).length, 1);
}));

test('incomplete OpenDART pagination blocks the required official source', async t => withStore(t, async ({store}) => {
  const result = await collectMarketIntelligenceSlot({
    ...sourceArgs({
      store, clock: fixedClock('2026-12-09T23:02:00.000Z'), search: searchBody(),
      officialOptions: {dartIncomplete: true},
    }),
    slotHour: 8,
  });
  assert.equal(result.official.complete, false);
  assert.equal(result.official.dart_status, 'failed');
  assert.equal(result.official.run.error_code, 'opendart_incomplete_response');
  assert.equal(result.preopen.status, 'blocked');
  assert.equal((await store(MI_SNAPSHOTS, {})).length, 0);
}));

test('required FRED failure blocks the snapshot while preserving the search receipt', async t => withStore(t, async ({store}) => {
  const result = await collectMarketIntelligenceSlot({
    ...sourceArgs({
      store, clock: fixedClock('2026-12-09T23:02:00.000Z'), search: searchBody(),
      officialOptions: {failFred: true},
    }),
    slotHour: 8,
  });
  assert.equal(result.search.status, 'changed');
  assert.equal(result.official.complete, false);
  assert.equal(result.official.failed_series[0].error, 'fred_http_503');
  assert.equal(result.preopen.status, 'blocked');
  assert.equal(result.preopen.reason, 'source_failure_or_incomplete');
  assert.equal((await store(MI_SNAPSHOTS, {})).length, 0);
  assert.equal((await store(MI_EVIDENCE, {kind: 'eq.perplexity_search'})).length, 1);
}));

test('future and delayed evidence cannot be used in the 08:00 snapshot', async t => withStore(t, async ({store}) => {
  const asOf = '2026-12-09T23:02:00.000Z';
  const result = await collectMarketIntelligenceSlot({
    ...sourceArgs({
      store, clock: fixedClock(asOf),
      search: searchBody({dateValue: '2026-12-10T08:05:00+09:00', updated: date}),
    }),
    slotHour: 8,
  });
  assert.equal(result.official.complete, true);
  assert.equal(result.preopen.status, 'blocked');
  assert.equal(result.preopen.reason, 'search_evidence_unavailable_asof');
  assert.equal((await store(MI_SNAPSHOTS, {})).length, 0);
  const lateReceipt = await createObservedPreopenSnapshot({
    store, session, slotHour: 8, searchRun: result.search, officialRun: result.official,
    clock: fixedClock('2026-12-09T23:01:00.000Z'),
  });
  assert.equal(lateReceipt.status, 'blocked');
  assert.equal(lateReceipt.reason, 'source_failure_or_incomplete');

  let calls = 0;
  const delayed = await runPerplexityCapture({
    store, session, slotHour: 8, key: 'fixture',
    fetcher: async () => { calls++; return Response.json(searchBody()); },
    clock: fixedClock('2026-12-10T00:05:00.000Z'),
  });
  assert.equal(delayed.status, 'missed_slot');
  assert.equal(delayed.run.slot_lag_ms, 65 * 60_000);
  assert.equal(calls, 0);
}));

test('corrections are immutable versions, duplicate content keeps its version ID, and lost references fail export', async t => withStore(t, async ({store}) => {
  const firstOfficialRun = await runOfficialCapture({
    store, session, slotHour: 8, fredKey: 'fixture-fred', dartKey: 'fixture-dart',
    dartCorpCode: '12345678', indicatorIds: ['DGS10'],
    fetcher: officialFetcher({dartFilingTitle: 'OCI contract filing'}),
    clock: fixedClock('2026-12-09T23:02:00.000Z'),
  });
  const officialRun = await runOfficialCapture({
    store, session, slotHour: 8, fredKey: 'fixture-fred', dartKey: 'fixture-dart',
    dartCorpCode: '12345678', indicatorIds: ['DGS10'],
    fetcher: officialFetcher({
      fredValue: '4.33', fredRealtimeStart: '2026-12-10',
      dartFilingTitle: 'OCI contract filing corrected',
    }),
    clock: fixedClock('2026-12-09T23:03:00.000Z'),
  });
  for (const kind of ['official_macro', 'official_filing']) {
    const firstRow = firstOfficialRun.evidence.find(item => item.kind === kind);
    const correctedRow = officialRun.evidence.find(item => item.kind === kind);
    assert.notEqual(correctedRow.id, firstRow.id);
    assert.equal(correctedRow.source_document_id, firstRow.source_document_id);
    assert.equal(correctedRow.previous_evidence_id, firstRow.evidence_id);
    assert.equal(correctedRow.version_type, 'correction_or_update');
  }
  const capture = (body, at) => runPerplexityCapture({
    store, session, slotHour: 8, key: 'fixture-search', fetcher: searchFetcher(body), clock: fixedClock(at),
  });
  const first = await capture(searchBody({id: 'first', excerpt: 'OCI contract update'}), '2026-12-09T23:02:00.000Z');
  const firstRow = first.evidence[0];
  const correction = await capture(searchBody({
    id: 'correction', excerpt: 'OCI contract correction amended', updated: '2026-12-10T08:03:00+09:00',
  }), '2026-12-09T23:03:00.000Z');
  const correctedRow = correction.evidence[0];
  assert.notEqual(correctedRow.id, firstRow.id);
  assert.equal(correctedRow.source_document_id, firstRow.source_document_id);
  assert.equal(correctedRow.previous_evidence_id, firstRow.evidence_id);
  assert.equal(correctedRow.version_type, 'correction_or_update');

  const duplicate = await capture(searchBody({
    id: 'duplicate', excerpt: 'OCI contract correction amended', updated: '2026-12-10T08:03:00+09:00',
  }), '2026-12-09T23:04:00.000Z');
  assert.equal(duplicate.status, 'no_change');
  assert.equal(duplicate.evidence[0].id, correctedRow.id);
  assert.equal((await store(MI_EVIDENCE, {})).length, 6);
  assert.equal((await store(MI_RECEIPTS, {evidence_id: 'eq.' + correctedRow.evidence_id})).length, 2);
  for (const kind of ['official_macro', 'official_filing']) {
    const row = officialRun.evidence.find(item => item.kind === kind);
    assert.equal((await store(MI_RECEIPTS, {evidence_id: 'eq.' + row.evidence_id})).length, 1);
  }

  const made = await createObservedPreopenSnapshot({
    store, session, slotHour: 8, searchRun: duplicate, officialRun,
    clock: fixedClock('2026-12-09T23:04:00.000Z'),
  });
  assert.equal(made.status, 'created');
  assert.equal((await exportObservedPreopen(store, {date, asOf: '2026-12-09T23:05:00.000Z'})).status, 'ready');

  const storedSnapshot = (await store(MI_SNAPSHOTS, {id: 'eq.' + made.snapshot.snapshotId}))[0];
  await store(MI_SNAPSHOTS, {id: 'eq.' + made.snapshot.snapshotId}, {
    method: 'PATCH', body: {source_run_ids: []}, prefer: 'return=representation',
  });
  const unlinked = await exportObservedPreopen(store, {date, asOf: '2026-12-09T23:05:00.000Z'});
  assert.equal(unlinked.status, 'unavailable');
  assert.equal(unlinked.reason, 'snapshot_reference_missing');
  await store(MI_SNAPSHOTS, {id: 'eq.' + made.snapshot.snapshotId}, {
    method: 'PATCH', body: {source_run_ids: storedSnapshot.source_run_ids}, prefer: 'return=representation',
  });

  const reference = storedSnapshot.references.find(item => item.evidenceId === correctedRow.evidence_id);
  await store(MI_EVIDENCE, {id: 'eq.' + reference.sourceVersionId}, {
    method: 'DELETE', prefer: 'return=representation',
  });
  const lost = await exportObservedPreopen(store, {date, asOf: '2026-12-09T23:05:00.000Z'});
  assert.equal(lost.status, 'unavailable');
  assert.equal(lost.reason, 'snapshot_reference_missing');
}));

test('restored evidence is never eligible for an observed export', async t => withStore(t, async ({store}) => {
  const args = sourceArgs({
    store, clock: fixedClock('2026-12-09T23:02:00.000Z'), search: searchBody(),
  });
  const [officialRun, searchRun] = await Promise.all([
    (async () => runOfficialCapture({
      store, session, slotHour: 8, fredKey: 'fixture-fred', dartKey: 'fixture-dart',
      dartCorpCode: '12345678', indicatorIds: ['DGS10'], fetcher: officialFetcher(), clock: args.clock,
    }))(),
    runPerplexityCapture({
      store, session, slotHour: 8, key: 'fixture-search',
      fetcher: args.searchFetcher, clock: args.clock,
    }),
  ]);
  const [row] = await store(MI_EVIDENCE, {id: 'eq.' + searchRun.evidence[0].id});
  const [receipt] = await store(MI_RECEIPTS, {id: 'eq.' + searchRun.receipts[0].id});
  await store(MI_EVIDENCE, {id: 'eq.' + row.id}, {
    method: 'PATCH', body: {origin: 'restored_archive'}, prefer: 'return=representation',
  });
  const made = await createObservedPreopenSnapshot({
    store, session, slotHour: 8, searchRun, officialRun,
    clock: fixedClock('2026-12-09T23:03:00.000Z'),
  });
  assert.equal(made.status, 'blocked');
  assert.equal(made.reason, 'search_evidence_unavailable_asof');
  assert.equal(receipt.origin, undefined);
  assert.equal((await store(MI_SNAPSHOTS, {})).length, 0);
}));
