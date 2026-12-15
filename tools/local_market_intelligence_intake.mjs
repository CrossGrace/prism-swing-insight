import {randomUUID} from 'node:crypto';
import {timestamp} from '../dashboard/swing/policy-lab/runtime/v3-market.mjs';
import {verifyIntakeRows, verifyPublishedHashes, MAX_SLOT_DELAY_MS, preopenDeadline, slotStart} from './market_intelligence_preopen.mjs';
import {hasCaptureProvenance, verifiedRead, MACRO, REPORTS, WATCHLIST,
  MI_INTAKE, MI_LOCKS, MI_RUNS, MI_SNAPSHOTS} from './market_intelligence_tables.mjs';
import {localRecordTransaction} from './prism_local_store.mjs';
import {byId, digest, existingRows, key, PREPARE_MS, TEST_DISPATCH_MS,
  preparePublicationHashes} from './local_market_intelligence_verification.mjs';

export {digest, PREPARE_MS, TEST_DISPATCH_MS};

function enabled(read) {
  const rows = read(WATCHLIST, {ticker: 'eq.010060'});
  return rows.length === 1 && rows[0].enabled === true;
}

export function claimIntake(root, date, started, ready, windowMs = 0) {
  return localRecordTransaction(root, ({read, insert}) => {
    const id = key(date);
    const [prior] = read(MI_INTAKE, byId(id));
    if (prior) return {claim: prior, acquired: false};
    const conflict = existingRows(read, date).length
      || read(MI_SNAPSHOTS, byId('preopen:010060:' + date)).length
      || read(MI_RUNS, {report_date: 'eq.' + date, scheduled_slot_kst: 'eq.8', ticker: 'eq.010060'}).length
      || ['official_sources', 'perplexity_search'].some(source =>
        read(MI_LOCKS, {lock_key: 'eq.' + date + ':08:' + source}).length);
    const status = conflict ? 'conflict' : ready && [0, TEST_DISPATCH_MS].includes(windowMs)
      && started >= slotStart(date) - PREPARE_MS
      && started <= slotStart(date) + windowMs && enabled(read)
      ? 'claimed' : 'missed_slot';
    const claim = {id, date, status, preparedAt: new Date(started).toISOString(), windowMs,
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
    const hashes = await verifyPublishedHashes(read, claim, byDate.get(claim.date) ?? []);
    if (hashes) verified.set(claim.id, hashes);
  }
  return verified;
}

// Preserve local provenance without requesting local-only columns from hosted stores.
export async function verifiedMarketStore(read, cutoff) {
  const claims = await verifiedPublications(read, cutoff);
  const reserved = new Map(read(MI_INTAKE, {}).map(claim => [claim.date, claim]));
  function visible(table, row) {
    if (table === 'prism_agent_daily_decisions' && row.mode === 'observed' && row.ticker === '010060') {
      const claim = reserved.get(row.target_date);
      return !claim || claims.has(claim.id) && timestamp(row.as_of) >= timestamp(claim.asOf);
    }
    if (table !== MACRO && table !== REPORTS) return true;
    if (row.available_at != null && !(timestamp(row.available_at) <= cutoff)) return false;
    if (row.phase === 'preopen' && (table === MACRO || row.ticker === '010060')
        && reserved.has(row.report_date) && !row.intakeId) return false;
    if (!row.intakeId) return !hasCaptureProvenance(row);
    return timestamp(row.asOf) <= cutoff
      && claims.get(row.intakeId)?.[table === MACRO ? 0 : 1] === digest(row);
  }
  const store = (table, query = {}) => {
    if ((table !== REPORTS && table !== MACRO) || !query.select || query.select === 'report_date')
      return read(table, query, visible);
    const fields = 'ticker,sourceClass,origin,synthetic,reconstructed,mode,stage,available_at,asOf,snapshotAsOf,'
      + 'snapshotId,snapshotSha256,packetId,packetSha256,intakeId,runIds,dispatchAt,dartReceivedAt,search_response_received_at';
    return read(table, {...query, select: query.select + ',' + fields}, visible);
  };
  return Object.assign(store, {[verifiedRead]: true});
}

// First commit both projections with no availability. Only a fresh transaction
// can verify that commit and publish, even after a crash or delayed flush.
export async function publishIntake(root, date, clock) {
  const status = await publicationStep(root, date, clock);
  return status === 'staged' ? publicationStep(root, date, clock) : status;
}

function publicationStep(root, date, clock) {
  const expired = new Error('expired');
  let finalize;
  return localRecordTransaction(root, async ({read, insert, update}) => {
    const [claim] = read(MI_INTAKE, byId(key(date)));
    if (!['claimed', 'staged', 'published'].includes(claim?.status)) return claim?.status ?? 'unclaimed';
    const now = clock();
    const published = claim.status === 'published';
    if (!published && +now >= preopenDeadline(date)) return 'expired';
    const existing = existingRows(read, date);
    if (published) {
      if (await verifyPublishedHashes(read, claim, existing)) return 'already_run';
      update(MI_INTAKE, {...claim, status: 'conflict'});
      return 'conflict';
    }
    const rows = await verifyIntakeRows(read, claim, now.toISOString());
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
    const hashesAt = preparePublicationHashes(rows);
    // The final synchronous writes can themselves be delayed. Re-stamp locally
    // on a clock tick, with a bounded rollback instead of backdating a slow write.
    finalize = () => {
      let stamp = +clock();
      for (let pass = 0; pass < 8; pass++) {
        if (!(stamp >= +now && stamp < preopenDeadline(date))) throw expired;
        const asOf = new Date(stamp).toISOString();
        for (const row of rows) Object.assign(row, {asOf, available_at: asOf});
        update(MACRO, rows[0]);
        update(REPORTS, rows[1]);
        update(MI_INTAKE, {...claim, status: 'published', ...hashesAt(asOf), asOf});
        const finished = +clock();
        if (finished === stamp) return;
        if (!(finished > stamp && finished < preopenDeadline(date))) throw expired;
        stamp = finished;
      }
      throw new Error('publication_clock_unstable');
    };
    return 'published';
  }, {beforeCommit: () => finalize?.()}).catch(error => {
    if (error === expired) return 'expired';
    throw error;
  });
}
