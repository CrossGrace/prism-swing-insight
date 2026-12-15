import {createHash} from 'node:crypto';
import {INDICATORS} from './collect_market_intelligence_macro.mjs';
import {canonicalJson, captureConstants, matchesCapturedVersion} from './market_intelligence_capture.mjs';
import {MACRO, REPORTS, MI_READS, MI_COMPLETIONS, MI_EVIDENCE, MI_RECEIPTS, MI_RUNS, MI_SNAPSHOTS} from './market_intelligence_tables.mjs';

export const slotStart = date => Date.parse(date + 'T08:00:00+09:00');
export const MAX_SLOT_DELAY_MS = captureConstants.maxSlotDelayMs;
export const key = date => '010060:' + date + ':08';
export const byId = id => ({id: 'eq.' + id});
const sha256 = text => createHash('sha256').update(text).digest('hex');
export const digest = value => sha256(canonicalJson(value));

export const preopenDeadline = date => Date.parse(date + 'T08:50:00+09:00');

export function existingRows(read, date) {
  const report_date = 'eq.' + date;
  return [
    ...read(MACRO, {report_date, phase: 'eq.preopen'}),
    ...read(REPORTS, {report_date, ticker: 'eq.010060'}),
  ];
}

// Only the writer that observed COMMIT return may issue this receipt.
// Never infer completion from the presence of the payload on restart.
export function completion(payload, at) {
  const record = {id: payload.id, payloadHash: digest(payload), completedAt: new Date(at).toISOString()};
  return {...record, hash: digest(record)};
}

export function completedAt(read, payload) {
  const [receipt] = read(MI_COMPLETIONS, byId(payload.id));
  const at = Date.parse(receipt?.completedAt);
  return Number.isFinite(at) && digest(receipt) === digest(completion(payload, at)) ? at : NaN;
}

export const fixtureTiming = Symbol('isolated dispatch test');
export const dispatchWindow = timing => timing === fixtureTiming || timing === 1000 ? 1000 : 0;
export const PREPARE_MS = 5000;

function validDispatch(claim, timing) {
  if (claim.dispatchMode === 'fixture') return timing === fixtureTiming && claim.windowMs === 1000;
  return claim.dispatchMode === 'local' && [0, 1000].includes(claim.windowMs)
    && (timing === undefined || timing !== fixtureTiming && claim.windowMs === dispatchWindow(timing));
}

export async function verifiedRows(read, claim, asOf, readSnapshot, timing) {
  const {date, runIds} = claim;
  if (claim.id !== key(date)) return null;
  const start = slotStart(date);
  const [stored] = read(MI_SNAPSHOTS, byId('preopen:010060:' + date));
  const snapshot = stored?.snapshot;
  const seal = Date.parse(snapshot?.asOf);
  const committed = stored && completedAt(read, stored);
  if (!(seal <= committed && committed <= start + MAX_SLOT_DELAY_MS && committed <= Date.parse(asOf))
      || !snapshot || stored.intake_id !== claim.id || Date.parse(claim.scheduledAt) !== start
      || !validDispatch(claim, timing)
      || !(Date.parse(claim.preparedAt) >= start - PREPARE_MS) || Date.parse(snapshot.capturedAt) < start
      || stored.created_at !== snapshot.asOf || seal > start + MAX_SLOT_DELAY_MS || stored.packet?.generatedAt !== snapshot.asOf
      || stored.packet?.asOf !== snapshot.asOf
      || stored.source_run_ids?.join() !== [runIds.official, runIds.search].join()) return null;

  const [official] = read(MI_RUNS, byId(runIds.official));
  const [search] = read(MI_RUNS, byId(runIds.search));
  const validRun = (run, source) => run?.source === source && run.report_date === date
    && run.ticker === '010060' && run.scheduled_slot_kst === 8 && run.lateness_status === 'on_time'
    && run.external_retry_performed === false && run.retry_count === 0
    && ['changed', 'no_change'].includes(run.status)
    && run.slot_lag_ms === Date.parse(run.started_at) - start && Date.parse(run.slot_scheduled_at) === start
    && run.slot_lag_ms >= 0 && run.slot_lag_ms <= claim.windowMs
    && Date.parse(run.started_at) >= Date.parse(claim.preparedAt)
    && Date.parse(run.captured_at) >= Date.parse(run.started_at) && Date.parse(run.captured_at) <= seal;
  if (!validRun(official, 'official_sources') || !validRun(search, 'perplexity_search')
      || stored.runs_hash !== digest([official, search])
      || snapshot.capturedAt !== [official.started_at, search.started_at].sort()[0]
      || official.dart_status !== 'success' || !(Date.parse(official.dart_started_at) >= Date.parse(official.started_at)
        && Date.parse(official.dart_started_at) <= start + claim.windowMs
        && official.dart_lag_ms === Date.parse(official.dart_started_at) - start
        && Date.parse(official.dart_captured_at) >= Date.parse(official.dart_started_at)
        && Date.parse(official.dart_captured_at) <= Date.parse(official.captured_at))) return null;
  const verifiedRead = (table, query) => {
    const rows = read(table, query);
    const item = rows[0];
    if (table === MI_EVIDENCE && item && ((item.kind === 'perplexity_search' ? search : official)
        .version_hashes?.[item.id] !== digest(item) || !matchesCapturedVersion(item)
        || item.indicator?.fredRealtimeStart > date)) return [];
    if (table === MI_RECEIPTS && item) {
      const run = item.evidence_id.startsWith('PERPLEXITY_SEARCH:') ? search : official;
      if (run.receipt_hashes?.[item.id] !== digest(item)
          || item.provider_request_id !== run.provider_request_id
          || item.run_id !== run.id || !run.receipt_ids.includes(item.id)
          || item.id !== createHash('sha256').update('receipt|' + run.id + '|' + item.source_version_id).digest('hex')
          || !(Date.parse(item.captured_at) >= Date.parse(run.started_at)
            && Date.parse(item.available_at) <= Date.parse(run.captured_at))) return [];
    }
    return rows;
  };
  const result = await readSnapshot(verifiedRead, {date, asOf});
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
    snapshotCommittedAt: new Date(committed).toISOString(), snapshotAsOf: snapshot.asOf,
    asOf, available_at: asOf, intakeId: claim.id, runIds,
    dartReceivedAt: official.dart_captured_at,
    dispatchAt: {fred: official.started_at, dart: official.dart_started_at, search: search.started_at},
  };
  return [
    {...macro, ticker: '010060', stage: '08', ...provenance},
    {...company, ...provenance},
  ];
}

export async function committedHashes(read, claim, existing, readSnapshot, timing) {
  try {
    const at = completedAt(read, claim);
    if (!(Date.parse(claim.asOf) <= at && at < preopenDeadline(claim.date))) return null;
    const rows = await verifiedRows(read, claim, claim.asOf, readSnapshot, timing);
    if (!rows || !(Date.parse(rows[0].snapshotCommittedAt) <= claim.stagedAt && claim.stagedAt <= Date.parse(claim.asOf))
        || digest(rows) !== claim.hash || digest(existing) !== claim.hash) return null;
    const hashes = rows.map(digest);
    return hashes.every((hash, index) => claim.rowHashes?.[index] === hash) ? {hashes, asOf: new Date(at).toISOString()} : null;
  } catch (error) {
    if (error.code === 'ERR_SQLITE_ERROR') throw error;
    return null;
  }
}

// A historical query cannot manufacture a live observation from a stored payload.
export function readReceipt(claim, proof, observedAt) {
  const record = {id: claim.id, publication: digest(claim), completedAt: proof.asOf, observedAt};
  return {...record, hash: digest(record)};
}

export async function publishedHashes(read, claim, existing, readSnapshot, timing) {
  const proof = await committedHashes(read, claim, existing, readSnapshot, timing);
  if (!proof) return null;
  const [receipt] = read(MI_READS, byId(claim.id));
  const at = Date.parse(receipt?.observedAt);
  if (!(Date.parse(proof.asOf) <= at && at < preopenDeadline(claim.date))) return null;
  const asOf = new Date(at).toISOString();
  return digest(receipt) === digest(readReceipt(claim, proof, asOf)) ? {...proof, asOf} : null;
}
