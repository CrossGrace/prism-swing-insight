import {validBriefing, validExecutive} from './local_mi_daily.mjs';
import {macroTimeline} from '../dashboard/swing/policy-lab/runtime/macro-context.mjs';
import {randomUUID} from 'node:crypto';
import {DECISIONS, packAgentEvidence} from './agent_daily_decisions.mjs';
import {timestamp} from '../dashboard/swing/policy-lab/runtime/v3-market.mjs';
import {verifyIntakeRows, verifyCommittedHashes, verifyPublishedHashes, MAX_SLOT_DELAY_MS, preopenDeadline, slotStart} from './market_intelligence_preopen.mjs';
import {hasCaptureProvenance, verifiedRead, MACRO, REPORTS, DAILY_MACRO, DAILY_REPORTS, WATCHLIST,
  MI_READS, MI_COMPLETIONS, MI_INTAKE, MI_LOCKS, MI_RUNS, MI_SNAPSHOTS} from './market_intelligence_tables.mjs';
import {localRecordTransaction} from './prism_local_store.mjs';
import {byId, completion, fixtureTiming, dispatchWindow, digest, existingRows, key, PREPARE_MS, readReceipt} from './local_market_intelligence_verification.mjs';

export {digest, PREPARE_MS};

function enabled(read) {
  const rows = read(WATCHLIST, {ticker: 'eq.010060'});
  return rows.length === 1 && rows[0].enabled === true;
}

export function claimIntake(root, date, started, ready, timing) {
  const windowMs = dispatchWindow(timing);
  return localRecordTransaction(root, ({read, insert}) => {
    const id = key(date);
    const [prior] = read(MI_INTAKE, byId(id));
    if (prior) return {claim: prior, acquired: false};
    const conflict = existingRows(read, date).length
      || read(MI_SNAPSHOTS, byId('preopen:010060:' + date)).length
      || read(MI_RUNS, {report_date: 'eq.' + date, scheduled_slot_kst: 'eq.8', ticker: 'eq.010060'}).length
      || ['official_sources', 'perplexity_search'].some(source =>
        read(MI_LOCKS, {lock_key: 'eq.' + date + ':08:' + source}).length);
    const status = conflict ? 'conflict' : ready
      && started >= slotStart(date) - PREPARE_MS
      && started <= slotStart(date) + windowMs && enabled(read)
      ? 'claimed' : 'missed_slot';
    const claim = {id, date, status, preparedAt: new Date(started).toISOString(), windowMs,
      dispatchMode: timing === fixtureTiming ? 'fixture' : 'local',
      scheduledAt: new Date(slotStart(date)).toISOString(),
      runIds: {official: randomUUID(), search: randomUUID()}};
    insert(MI_INTAKE, claim);
    const locks = {};
    if (status === 'claimed') {
      for (const source of ['official_sources', 'perplexity_search']) {
        const lock = {lock_key: date + ':08:' + source, owner: randomUUID(), acquired_at: claim.preparedAt,
          expires_at: new Date(slotStart(date) + MAX_SLOT_DELAY_MS).toISOString()};
        insert(MI_LOCKS, lock);
        locks[source] = lock;
      }
    }
    return {claim, locks, acquired: status === 'claimed'};
  });
}

export async function verifiedPublications(read, cutoff) {
  const claims = read(MI_INTAKE, {status: 'eq.published'});
  const verified = new Map();
  if (!claims.length) return verified;
  const byDate = Map.groupBy([
    ...read(MACRO, {phase: 'eq.preopen'}),
    ...read(REPORTS, {ticker: 'eq.010060'}),
  ], row => row.report_date);
  for (const claim of claims) {
    if (!(Date.parse(claim.asOf) <= cutoff)) continue;
    const rows = byDate.get(claim.date) ?? [];
    const proof = await verifyPublishedHashes(read, claim, rows);
    if (!proof || !(timestamp(proof.asOf) <= cutoff)) continue;
    const [today, company] = rows.map(row => ({...row, available_at: proof.asOf}));
    const packed = packAgentEvidence({today, company, executiveSummaries: []}, null, timestamp(proof.asOf));
    // Compare the persisted JSON form, including provider receipt IDs and availability.
    const evidence = new Map(JSON.parse(JSON.stringify(packed)).map(item => [item.id, digest(item)]));
    verified.set(claim.id, {...proof, evidence, snapshotId: today.snapshotId,
      packetId: today.packetId, packetSha256: today.packetSha256});
  }
  return verified;
}

// Preserve local provenance without requesting local-only columns from hosted stores.
export async function verifiedMarketStore(read, cutoff, {rejectInvalidSummary = false} = {}) {
  const claims = await verifiedPublications(read, cutoff);
  const reserved = new Map(read(MI_INTAKE, {}).map(claim => [claim.date, claim]));
  const localDates = new Set(read(MI_SNAPSHOTS, {}).filter(row => row.intake_id)
    .map(row => row.snapshot?.tradeDate));
  function visible(table, row, querySummaryOnly = false) {
    if (table === DECISIONS && row.ticker === '010060') {
      const claim = reserved.get(row.target_date);
      const evidence = row.evidence ?? [];
      if (!Array.isArray(evidence)) return false;
      const captured = row.snapshotId || row.packetId || row.packetSha256 || evidence.some(item => item?.intakeId || item?.sources?.some(source => source?.receiptId));
      if (!claim) return !captured && !localDates.has(row.target_date);
      // An archive-only decision is independent. A plan may cite just one
      // archive item despite having received the full decision as input.
      if (!captured && row.mode === 'retrospective' && row.version?.startsWith('A1')
          && evidence.length && evidence.every(item => item?.reconstructed && item.id?.startsWith('archive:')))
        return true;
      const proof = claims.get(claim.id);
      if (!proof || !(timestamp(row.as_of) >= timestamp(proof.asOf))) return false;
      if ((row.snapshotId || row.packetId || row.packetSha256)
          && ['snapshotId', 'packetId', 'packetSha256'].some(field => row[field] !== proof[field])) return false;
      return evidence.every(item => {
        if (!item || item.intakeId && item.intakeId !== claim.id) return false;
        if (proof.evidence.has(item.id)) return proof.evidence.get(item.id) === digest(item);
        return !item.id?.startsWith('macro:') && !item.sources?.some(source => source?.receiptId);
      });
    }
    // Quarantine invalid editorial text on the read projection only. Keep numeric rows usable.
    if (!row.intakeId && (table === DAILY_MACRO || table === MACRO && row.phase !== 'reconstructed')
        && row.executive_summary && !validExecutive(row)) {
      // Frozen decisions must not silently substitute a numbers-only request.
      if (querySummaryOnly || rejectInvalidSummary) return false;
      row.executive_summary = null;
    }
    if (table === DAILY_REPORTS || table === REPORTS && !row.intakeId && row.provider === 'Perplexity') {
      if (!validBriefing(row) || !(timestamp(row.collected_at) <= cutoff)
          || row.available_at != null && !(timestamp(row.available_at) <= cutoff)) return false;
    }
    if (table !== MACRO && table !== REPORTS) return true;
    if (row.available_at != null && !(timestamp(row.available_at) <= cutoff)) return false;
    if (row.phase === 'preopen' && (table === MACRO || row.ticker === '010060')
        && reserved.has(row.report_date) && !row.intakeId) return false;
    if (!row.intakeId) return !hasCaptureProvenance(row);
    const proof = claims.get(row.intakeId);
    if (proof?.hashes[table === MACRO ? 0 : 1] !== digest(row)) return false;
    // SQL rows are fresh JSON copies. Consumers see only post-COMMIT availability.
    row.asOf = row.available_at = proof.asOf;
    return true;
  }
  const store = (table, query = {}) => {
    const filter = query.executive_summary === 'not.is.null' ? (name,row) => visible(name,row,true) : visible;
    if ((table !== REPORTS && table !== MACRO) || !query.select || query.select === 'report_date')
      return read(table, query, filter);
    const fields = 'ticker,sourceClass,origin,synthetic,reconstructed,mode,stage,available_at,asOf,snapshotAsOf,snapshotCommittedAt,'
      + 'snapshotId,snapshotSha256,packetId,packetSha256,intakeId,runIds,dispatchAt,dartReceivedAt,search_response_received_at';
    return read(table, {...query, select: query.select + ',' + fields}, filter);
  };
  return Object.assign(store, {[verifiedRead]: true});
}

// First commit both projections with no availability. Only a fresh transaction
// can verify that commit and publish, even after a crash or delayed flush.
export async function publishIntake(root, date, clock, timing) {
  const step = () => publicationStep(root, date, clock, timing);
  let result = await step();
  if (result === 'staged') result = await step();
  if (typeof result === 'string') return result;
  // This writer alone knows which exact transaction just returned successfully.
  // A crash in this gap leaves committed but permanently invisible data.
  const at = +clock();
  if (!(Date.parse(result.asOf) <= at && at < preopenDeadline(date))) return 'expired';
  const status = await localRecordTransaction(root, ({read, insert}) => {
    const [claim] = read(MI_INTAKE, byId(result.id));
    if (!claim || digest(claim) !== digest(result)) return 'conflict';
    insert(MI_COMPLETIONS, completion(result, at));
    return 'committed';
  });
  if (status !== 'committed') return status;

  const live = await readLiveEvidence(root, date, clock, timing);
  if (live.status !== 'ready') return live.status;
  // Audit an already completed, independently usable read. The audit write is
  // never a prerequisite for live consumption and cannot change the read time.
  return localRecordTransaction(root, ({read, insert}) => {
    const [claim] = read(MI_INTAKE, byId(result.id));
    if (!claim || digest(result) !== live.receipt.publication || digest(claim) !== live.receipt.publication
        || digest(existingRows(read, date)) !== claim.hash) return 'conflict';
    insert(MI_READS, live.receipt);
    return 'published';
  });
}

// Current time only. This read-only path cannot backfill a missed observation.
// A historical asOf must instead use publishedHashes with a durable read receipt.
export async function readLiveEvidence(root, date, clock = Date.now, timing) {
  const observed = await localRecordTransaction(root, async ({read}) => {
    const [claim] = read(MI_INTAKE, byId(key(date)));
    if (claim?.status !== 'published') return null;
    const rows = existingRows(read, date);
    const proof = await verifyCommittedHashes(read, claim, rows, timing);
    return proof && {claim, rows, proof};
  }, {readOnly: true});
  if (!observed) return {status: 'unconfirmed'};
  const {claim, rows, proof} = observed;
  const now = +clock();
  if (!(timestamp(proof.asOf) <= now && now < preopenDeadline(date))) return {status: 'expired'};
  const asOf = new Date(now).toISOString();
  const [macro, company] = rows.map(row => ({...row, asOf, available_at: asOf}));
  const context = macroTimeline([macro], [company])(now, '010060');
  const evidence = packAgentEvidence(context, null, now);
  if (!evidence.some(item => item.kind === 'macro') || !evidence.some(item => item.id.startsWith('company:')))
    return {status: 'unconfirmed'};
  return {status: 'ready', evidence, receipt: readReceipt(claim, proof, asOf)};
}

function publicationStep(root, date, clock, timing) {
  const expired = new Error('expired');
  let finalize;
  return localRecordTransaction(root, async ({read, insert, update}) => {
    const [claim] = read(MI_INTAKE, byId(key(date)));
    if (!['claimed', 'staged', 'published'].includes(claim?.status)) return claim?.status ?? 'unclaimed';
    const now = clock();
    const published = claim.status === 'published';
    if (!published && +now >= preopenDeadline(date)) return 'expired';
    const existing = existingRows(read, date);
    if (claim.dispatchMode === 'local' && claim.windowMs !== dispatchWindow(timing))
      return 'timing_mismatch';
    if (published) {
      if (!read(MI_COMPLETIONS, byId(claim.id)).length || !read(MI_READS, byId(claim.id)).length) return 'unconfirmed';
      if (await verifyPublishedHashes(read, claim, existing, timing)) return 'already_run';
      update(MI_INTAKE, {...claim, status: 'conflict'});
      return 'conflict';
    }
    const rows = await verifyIntakeRows(read, claim, now.toISOString(), timing);
    if (!rows) return 'unconfirmed';
    if (!enabled(read)) return 'conflict';
    const pending = rows.map(row => ({...row, asOf: null, available_at: null}));
    if (claim.status === 'claimed') {
      if (existing.length) return 'conflict';
      insert(MACRO, pending[0]);
      insert(REPORTS, pending[1]);
      const stagedAt = +clock();
      update(MI_INTAKE, {...claim, status: 'staged', stagedAt});
      finalize = () => {
        const end = +clock();
        if (!(+now <= stagedAt && stagedAt <= end && end < preopenDeadline(date))) throw expired;
      };
      return 'staged';
    }
    if (!(claim.stagedAt <= +now) || digest(existing) !== digest(pending)) return 'conflict';
    // These timestamps identify the payload. Historical availability requires
    // an independent read of the committed confirmation.
    const publication = {...claim, status: 'published', asOf: now.toISOString(),
      hash: digest(rows), rowHashes: rows.map(digest)};
    update(MACRO, rows[0]);
    update(REPORTS, rows[1]);
    update(MI_INTAKE, publication);
    finalize = () => {
      const end = +clock();
      if (!(+now <= end && end < preopenDeadline(date))) throw expired;
    };
    return publication;
  }, {beforeCommit: () => finalize?.()}).catch(error => {
    if (error === expired) return 'expired';
    throw error;
  });
}
