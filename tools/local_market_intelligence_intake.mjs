import {createHash, randomUUID} from 'node:crypto';
import {INDICATORS} from './collect_market_intelligence_macro.mjs';
import {canonicalJson, matchesCapturedVersion} from './market_intelligence_capture.mjs';
import {exportObservedPreopen, MAX_SLOT_DELAY_MS, preopenDeadline, slotStart} from './market_intelligence_preopen.mjs';
import {MACRO, REPORTS, WATCHLIST, MI_EVIDENCE, MI_INTAKE, MI_LOCKS, MI_RECEIPTS,
  MI_RUNS, MI_SNAPSHOTS} from './market_intelligence_tables.mjs';
import {localRecordTransaction} from './prism_local_store.mjs';

const key = date => '010060:' + date + ':08';
const byId = id => ({id: 'eq.' + id});
export const digest = value => createHash('sha256').update(canonicalJson(value)).digest('hex');

function enabled(read) {
  const rows = read(WATCHLIST, {ticker: 'eq.010060'});
  return rows.length === 1 && rows[0].enabled === true;
}

function existingRows(read, date) {
  const report_date = 'eq.' + date;
  return [
    ...read(MACRO, {report_date, phase: 'eq.preopen'}),
    ...read(REPORTS, {report_date, ticker: 'eq.010060'}),
  ];
}

export function claimIntake(root, date, started, ready) {
  return localRecordTransaction(root, ({read, insert}) => {
    const id = key(date);
    const [prior] = read(MI_INTAKE, byId(id));
    if (prior) return {claim: prior, acquired: false};
    const conflict = existingRows(read, date).length
      || read(MI_SNAPSHOTS, byId('preopen:010060:' + date)).length
      || read(MI_RUNS, {report_date: 'eq.' + date, scheduled_slot_kst: 'eq.8', ticker: 'eq.010060'}).length
      || ['official_sources', 'perplexity_search'].some(source =>
        read(MI_LOCKS, {lock_key: 'eq.' + date + ':08:' + source}).length);
    const status = conflict ? 'conflict' : ready && started === slotStart(date) && enabled(read)
      ? 'claimed' : 'missed_slot';
    const claim = {id, date, status, startedAt: new Date(started).toISOString(),
      runIds: {official: randomUUID(), search: randomUUID()}};
    insert(MI_INTAKE, claim);
    return {claim, acquired: status === 'claimed'};
  });
}

async function verifiedRows(read, claim, asOf) {
  const {date, runIds} = claim;
  const start = slotStart(date);
  const [stored] = read(MI_SNAPSHOTS, byId('preopen:010060:' + date));
  const snapshot = stored?.snapshot;
  const seal = Date.parse(snapshot?.asOf);
  if (!snapshot || Date.parse(claim.startedAt) !== start || Date.parse(snapshot.capturedAt) < start
      || seal > start + MAX_SLOT_DELAY_MS || stored.packet?.generatedAt !== snapshot.asOf
      || stored.packet?.asOf !== snapshot.asOf
      || stored.source_run_ids?.join() !== [runIds.official, runIds.search].join()) return null;

  const [official] = read(MI_RUNS, byId(runIds.official));
  const [search] = read(MI_RUNS, byId(runIds.search));
  const validRun = (run, source) => run?.source === source && run.report_date === date
    && run.ticker === '010060' && run.scheduled_slot_kst === 8 && run.lateness_status === 'on_time'
    && run.external_retry_performed === false && run.retry_count === 0
    && ['changed', 'no_change'].includes(run.status)
    && Date.parse(run.started_at) >= start && Date.parse(run.captured_at) <= seal;
  if (!validRun(official, 'official_sources') || !validRun(search, 'perplexity_search')
      || snapshot.capturedAt !== [official.started_at, search.started_at].sort()[0]
      || official.dart_status !== 'success' || !(Date.parse(official.dart_captured_at) >= Date.parse(official.started_at)
        && Date.parse(official.dart_captured_at) <= Date.parse(official.captured_at))) return null;
  const verifiedRead = (table, query) => {
    const rows = read(table, query);
    const item = rows[0];
    if (table === MI_EVIDENCE && item && (!matchesCapturedVersion(item)
        || item.indicator?.fredRealtimeStart > date)) return [];
    if (table === MI_RECEIPTS && item) {
      const run = item.evidence_id.startsWith('PERPLEXITY_SEARCH:') ? search : official;
      if (item.run_id !== run.id || !run.receipt_ids.includes(item.id)
          || item.id !== createHash('sha256').update('receipt|' + run.id + '|' + item.source_version_id).digest('hex')
          || !(Date.parse(item.captured_at) >= Date.parse(run.started_at)
            && Date.parse(item.available_at) <= Date.parse(run.captured_at))) return [];
    }
    return rows;
  };
  const result = await exportObservedPreopen(verifiedRead, {date, asOf});
  if (result.status !== 'ready') return null;
  const {macro, company, packet} = result;
  const ids = Object.keys(INDICATORS);
  if (macro.indicators.length !== ids.length || !ids.every(id => macro.indicators.some(item => item.id === id))
      || !company.sections.some(section => section.sources.some(item => item.kind === 'perplexity_search')))
    return null;
  // The combined projection cannot exist before sealing, including empty DART responses.
  const provenance = {
    sourceClass: 'observed', origin: snapshot.origin, snapshotId: snapshot.snapshotId,
    snapshotSha256: snapshot.contentSha256, packetId: packet.packetId, packetSha256: packet.contentSha256,
    snapshotAsOf: snapshot.asOf, asOf, available_at: asOf, intakeId: claim.id, runIds,
    dartReceivedAt: official.dart_captured_at,
  };
  const indicators = macro.indicators.map(item => item.observedPrecision === 'date'
    ? {...item, observedAt: null} : item);
  return [
    {...macro, indicators, ticker: '010060', stage: '08', ...provenance},
    {...company, ...provenance},
  ];
}

export function publishIntake(root, date, clock) {
  return localRecordTransaction(root, async ({read, insert, update}) => {
    const [claim] = read(MI_INTAKE, byId(key(date)));
    if (!['claimed', 'published'].includes(claim?.status)) return claim?.status ?? 'unclaimed';
    const now = clock();
    const published = claim.status === 'published';
    if (!published && +now >= preopenDeadline(date)) return 'expired';
    const rows = await verifiedRows(read, claim, published ? claim.asOf : now.toISOString());
    if (!rows) return published ? 'conflict' : 'unconfirmed';
    const existing = existingRows(read, date);
    const hash = digest(rows);
    if (published) return claim.hash === hash && digest(existing) === hash ? 'already_run' : 'conflict';
    if (existing.length || !enabled(read)) return 'conflict';
    const finished = +clock();
    if (!(finished >= +now && finished < preopenDeadline(date))) return 'expired';
    insert(MACRO, rows[0]);
    insert(REPORTS, rows[1]);
    update(MI_INTAKE, {...claim, status: 'published', hash, rowHashes: rows.map(digest), asOf: rows[0].asOf});
    return 'published';
  });
}
