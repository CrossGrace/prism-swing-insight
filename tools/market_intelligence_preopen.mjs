import {sourceTimes, sourceInstant} from './market_intelligence_source_time.mjs';
import {micros} from './point_b_cutoff.mjs';
import {createHash, randomUUID} from 'node:crypto';
import {SECTIONS} from '../dashboard/swing/policy-lab/market-intelligence-config.mjs';
import {
  MI_COMPLETIONS, MI_EVIDENCE, MI_INTAKE, MI_RECEIPTS, MI_SNAPSHOTS,
} from './market_intelligence_tables.mjs';
import {canonicalJson, recordRun, unsupportedPrecision, validKrxSession} from './market_intelligence_capture.mjs';
import {byId, completion, digest, existingRows, key, MAX_SLOT_DELAY_MS, preopenDeadline, committedHashes, publishedHashes, slotStart, verifiedRows} from './local_market_intelligence_verification.mjs';

const SECTION_IDS = Object.keys(SECTIONS);
export {MAX_SLOT_DELAY_MS, preopenDeadline, slotStart};
const sha256 = value => createHash('sha256').update(String(value)).digest('hex');
const timestamp = value => unsupportedPrecision(value) ? NaN : Date.parse(value);
const iso = value => new Date(value).toISOString();
const kstIso = value => new Date(+new Date(value) + 9 * 3_600_000).toISOString().replace(/Z$/, '+09:00');
const isDate = value => {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = Date.parse(value + 'T00:00:00.000Z');
  return Number.isFinite(parsed) && new Date(parsed).toISOString().slice(0, 10) === value;
};

function kstDate(value) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(new Date(value));
  const fields = Object.fromEntries(parts.map(({type, value: part}) => [type, part]));
  return fields.year + '-' + fields.month + '-' + fields.day;
}

export const validSession = session => validKrxSession(session, 8);

function blocked(reason) {
  return {status: 'blocked', reason, snapshot: null};
}

async function logBlocked(store, date, asOf, reason) {
  await recordRun(store, {
    id: randomUUID(), source: 'preopen_snapshot', ticker: '010060',
    report_date: date, scheduled_slot_kst: 8, phase: 'preopen',
    started_at: asOf, captured_at: asOf,
    started_at_kst: kstIso(asOf), captured_at_kst: kstIso(asOf),
    status: 'blocked', error_code: reason, version_count: 0,
    meaningful_change_count: 0, retry_count: 0, external_retry_performed: false,
  });
}

function sourceRunReady(result, source, date, asOf) {
  const run = result?.run;
  const started = timestamp(run?.started_at);
  const captured = timestamp(run?.captured_at);
  return result && ['changed', 'no_change'].includes(result.status)
    && run?.source === source && run.report_date === date && run.scheduled_slot_kst === 8
    && run.lateness_status === 'on_time' && run.external_retry_performed === false
    && run.retry_count === 0 && Array.isArray(run.receipt_ids)
    && Number.isFinite(started) && started >= slotStart(date)
    && started <= asOf && Number.isFinite(captured) && captured <= asOf
    && Array.isArray(result.receipts) && result.receipts.length > 0
    && result.receipts.every(item => item.run_id === run.id && run.receipt_ids.includes(item.id));
}

export function validEvidenceAt(row, receipt, date, asOfMs) {
  const firstCapture = sourceInstant(row?.captured_at);
  const firstAvailable = sourceInstant(row?.available_at);
  const captured = sourceInstant(receipt?.captured_at);
  const available = sourceInstant(receipt?.available_at);
  if (row?.kind === 'perplexity_search') {
    const times = sourceTimes({date:row.published_raw,last_updated:row.last_updated_raw},firstAvailable);
    if (!times || !receipt || times.published.at !== row.published_at || times.updated.at !== row.last_updated_at
        || (times.published.raw?.slice(0,10) ?? null) !== row.published_date
        || (times.updated.raw?.slice(0,10) ?? null) !== row.last_updated_date
        || ['published_at','published_date','last_updated_at','last_updated_date'].some(key => receipt[key] !== row[key])) {
      return false;
    }
  }
  const published = row?.published_at ? timestamp(row.published_at) : null;
  const updated = row?.last_updated_at ? timestamp(row.last_updated_at) : null;
  const observed = row?.indicator?.observedAt ? timestamp(row.indicator.observedAt) : null;
  return row && receipt && !row.synthetic && !row.backfilled && !receipt.reconstructed
    && !receipt.synthetic && !receipt.backfilled && ![row.published_raw, row.last_updated_raw].some(unsupportedPrecision)
    && row.reconstructed !== true && row.origin === 'direct_capture'
    && row.observed === true && receipt.availability_basis !== 'unverified'
    && Number.isFinite(captured) && Number.isFinite(available)
    && firstCapture <= firstAvailable && firstCapture <= captured && firstAvailable <= available
    && captured <= available && available <= asOfMs
    && (!row.published_at || Number.isFinite(published) && published <= firstAvailable)
    && (!row.last_updated_at || Number.isFinite(updated) && updated <= firstAvailable)
    && (!row.published_date || isDate(row.published_date) && row.published_date <= date)
    && (!row.last_updated_date || isDate(row.last_updated_date) && row.last_updated_date <= date)
    && (!row.observation_date || isDate(row.observation_date) && row.observation_date <= date)
    && (!row.indicator?.observedAt || Number.isFinite(observed) && observed <= firstAvailable)
    && (!receipt.published_at || timestamp(receipt.published_at) <= available)
    && (!receipt.last_updated_at || timestamp(receipt.last_updated_at) <= available)
    && receipt.evidence_id === row.evidence_id
    && receipt.source_version_id === row.id
    && receipt.content_sha256 === row.content_hash;
}

function sourceForPointB(row, receipt) {
  return {
    id: row.evidence_id, sourceVersionId: row.id, sourceId: receipt.source_id, receiptId: receipt.id, runId: receipt.run_id,
    contentSha256: row.content_hash,
    kind: row.kind, source: row.source, title: row.title, url: row.url, excerpt: row.excerpt,
    date: row.published_date || row.observation_date || null,
    publishedAt: row.published_at || null, lastUpdatedAt: row.last_updated_at || null,
    capturedAt: receipt.captured_at, availableAt: receipt.available_at, reconstructed: false,
  };
}

function sectionFor(id, pairs) {
  const sources = pairs.map(({row, receipt}) => sourceForPointB(row, receipt))
    .filter(source => source.title || source.excerpt);
  const summary = sources.length
    ? sources.slice(0, 6).map(source => source.excerpt
      ? source.title + ' — ' + source.excerpt : source.title).join('\n').slice(0, 1600)
    : 'No verified source excerpts are available.';
  return {
    id, summary, sources: sources.slice(0, 6),
    availableAt: sources.length ? sources.map(item => item.availableAt).sort().at(-1) : null,
  };
}

function sectionMatches(id, row) {
  const text = (row.title + ' ' + row.excerpt).toLocaleLowerCase();
  if (row.kind === 'official_filing') return id === 'company';
  if (id === 'company') return /oci|010060|dart|holdings|earnings|filing|contract|company/.test(text);
  if (id === 'markets') return /nasdaq|s&p|kospi|kosdaq|yield|rate|exchange|forex|index|dollar|fed|fred|market/.test(text);
  if (id === 'sector') return /solar|polysilicon|wafer|module|inverter|tan|fslr|enph/.test(text);
  if (id === 'policy') return /section\s*232|tariff|uflpa|feoc|antidumping|trade|policy/.test(text);
  return false;
}

function materializeSections(pairs) {
  return SECTION_IDS.map(id => sectionFor(id, pairs.filter(({row}) => sectionMatches(id, row))));
}

function snapshotCore(snapshot) {
  const {contentSha256: _contentSha256, ...core} = snapshot;
  return core;
}

function packetCore(packet) {
  const {contentSha256: _contentSha256, ...core} = packet;
  return core;
}

export function validateSnapshotV1(snapshot) {
  const required = [
    'contractVersion', 'snapshotId', 'ticker', 'tradeDate', 'source', 'origin',
    'asOf', 'capturedAt', 'availableAt', 'contentSha256', 'evidence',
  ];
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)
      || Object.keys(snapshot).sort().join('|') !== required.slice().sort().join('|')) return false;
  if (snapshot.contractVersion !== 'agentic-v1' || snapshot.ticker !== '010060'
      || !isDate(snapshot.tradeDate) || !['observed', 'synthetic'].includes(snapshot.source)
      || !['direct_capture', 'restored_archive', 'synthetic_fixture'].includes(snapshot.origin)
      || typeof snapshot.snapshotId !== 'string' || !snapshot.snapshotId
      || !/^[a-f0-9]{64}$/.test(snapshot.contentSha256) || !Array.isArray(snapshot.evidence)) return false;
  const captured = timestamp(snapshot.capturedAt);
  const available = timestamp(snapshot.availableAt);
  const asOf = timestamp(snapshot.asOf);
  if (![captured, available, asOf].every(Number.isFinite) || captured > available || available > asOf) return false;
  if (snapshot.evidence.some(ref => !ref || typeof ref.id !== 'string' || !ref.id
      || typeof ref.kind !== 'string' || !ref.kind || !Number.isFinite(timestamp(ref.availableAt))
      || timestamp(ref.availableAt) > asOf || !/^[a-f0-9]{64}$/.test(ref.sha256))) return false;
  return sha256(canonicalJson(snapshotCore(snapshot))) === snapshot.contentSha256;
}

export function validatePacketV1(packet, snapshot) {
  const required = [
    'contractVersion', 'packetId', 'ticker', 'tradeDate', 'sourceClass', 'snapshotId',
    'snapshotSha256', 'asOf', 'generatedAt', 'contentSha256', 'evidenceIds',
  ];
  if (!packet || typeof packet !== 'object' || Array.isArray(packet)
      || Object.keys(packet).sort().join('|') !== required.slice().sort().join('|')) return false;
  if (packet.contractVersion !== 'agentic-v1' || packet.ticker !== '010060'
      || typeof packet.packetId !== 'string' || packet.packetId !== 'packet:' + snapshot?.snapshotId
      || !isDate(packet.tradeDate) || !['observed', 'synthetic', 'restored'].includes(packet.sourceClass)
      || !Array.isArray(packet.evidenceIds) || !/^[a-f0-9]{64}$/.test(packet.contentSha256)
      || packet.snapshotId !== snapshot?.snapshotId
      || packet.snapshotSha256 !== snapshot?.contentSha256
      || packet.tradeDate !== snapshot?.tradeDate
      || packet.evidenceIds.join('|') !== snapshot?.evidence.map(item => item.id).join('|')) return false;
  const asOf = timestamp(packet.asOf);
  const generatedAt = timestamp(packet.generatedAt);
  if (!Number.isFinite(asOf) || !Number.isFinite(generatedAt)
      || asOf < timestamp(snapshot.asOf) || generatedAt < asOf) return false;
  return sha256(canonicalJson(packetCore(packet))) === packet.contentSha256;
}

export async function createObservedPreopenSnapshot({
  store, session, slotHour = 8, searchRun, officialRun, intakeId, clock = () => new Date(),
}) {
  let asOf = iso(clock());
  const date = session?.date;
  if (!validSession(session)) {
    await logBlocked(store, isDate(date) ? date : kstDate(asOf), asOf, 'not_krx_session');
    return blocked('not_krx_session');
  }
  if (slotHour !== 8) {
    await logBlocked(store, date, asOf, 'not_08_slot');
    return blocked('not_08_slot');
  }
  const snapshotId = 'preopen:010060:' + date;
  const [existing] = await store(MI_SNAPSHOTS, {id: 'eq.' + snapshotId, limit: 1});
  if (existing?.intake_id) return blocked('snapshot_already_sealed');
  if (existing?.id === snapshotId && existing.snapshot?.snapshotId === snapshotId
      && existing.snapshot.source === 'observed' && existing.snapshot.origin === 'direct_capture'
      && validateSnapshotV1(existing.snapshot) && existing.packet?.sourceClass === 'observed'
      && existing.packet.packetId === 'packet:' + snapshotId
      && validatePacketV1(existing.packet, existing.snapshot)) {
    return {status: 'exists', snapshot: existing.snapshot, packet: existing.packet};
  }
  const asOfMs = timestamp(asOf);
  if (kstDate(asOf) !== date) {
    await logBlocked(store, date, asOf, 'not_same_krx_session_date');
    return blocked('not_same_krx_session_date');
  }
  if (asOfMs < slotStart(date)) {
    await logBlocked(store, date, asOf, 'before_0800_slot');
    return blocked('before_0800_slot');
  }
  if (asOfMs - slotStart(date) > MAX_SLOT_DELAY_MS) {
    await logBlocked(store, date, asOf, 'delayed_0800_slot');
    return blocked('delayed_0800_slot');
  }
  if (asOfMs >= preopenDeadline(date)) {
    await logBlocked(store, date, asOf, 'after_0850_deadline');
    return blocked('after_0850_deadline');
  }
  if (!sourceRunReady(searchRun, 'perplexity_search', date, asOfMs)
      || !sourceRunReady(officialRun, 'official_sources', date, asOfMs)
      || officialRun.complete !== true || officialRun.all_current !== true
      || !Array.isArray(officialRun.indicators) || !officialRun.indicators.length
      || !officialRun.indicators.every(item => item.status === 'current' && Number.isFinite(item.value))) {
    const reason = searchRun?.error_code === 'invalid_source_time' && sourceRunReady(officialRun, 'official_sources', date, asOfMs)
      ? 'search_evidence_unavailable_asof' : 'source_failure_or_incomplete';
    await logBlocked(store, date, asOf, reason);
    return blocked(reason);
  }

  const pairs = [];
  for (const receipt of [...officialRun.receipts, ...searchRun.receipts]) {
    const [row] = await store(MI_EVIDENCE, {id: 'eq.' + receipt.source_version_id, limit: 1});
    if (!row || !validEvidenceAt(row, receipt, date, asOfMs)) {
      const reason = row?.kind === 'perplexity_search'
        ? 'search_evidence_unavailable_asof' : 'source_reference_missing_or_invalid';
      await logBlocked(store, date, asOf, reason);
      return blocked(reason);
    }
    pairs.push({row, receipt});
  }
  const macroPairs = pairs.filter(({row}) => row.kind === 'official_macro');
  const searchPairs = pairs.filter(({row}) => row.kind === 'perplexity_search');
  const expectedSeries = new Set(officialRun.indicators.map(item => item.id));
  const savedSeries = new Set(macroPairs.map(({row}) => row.series_id));
  if (!macroPairs.length || expectedSeries.size !== savedSeries.size
      || [...expectedSeries].some(id => !savedSeries.has(id))) {
    await logBlocked(store, date, asOf, 'required_fred_evidence_missing');
    return blocked('required_fred_evidence_missing');
  }
  if (!searchPairs.length) {
    await logBlocked(store, date, asOf, 'search_evidence_unavailable_asof');
    return blocked('search_evidence_unavailable_asof');
  }

  const uniquePairs = [...new Map(pairs.map(pair => [pair.row.evidence_id, pair])).values()];
  const evidence = uniquePairs.map(({row, receipt}) => ({
    id: row.evidence_id, kind: row.kind, availableAt: receipt.available_at, sha256: row.content_hash,
  })).sort((left, right) => left.id.localeCompare(right.id));
  const referenceRows = uniquePairs.map(({row, receipt}) => ({
    evidenceId: row.evidence_id, sourceVersionId: row.id, receiptId: receipt.id,
  })).sort((left, right) => left.evidenceId.localeCompare(right.evidenceId));
  const capturedAt = [searchRun.run.started_at, officialRun.run.started_at].sort()[0];
  const availableAt = evidence.map(item => item.availableAt).sort().at(-1);
  const generated = +clock();
  if (!(generated >= asOfMs && generated <= slotStart(date) + MAX_SLOT_DELAY_MS))
    return blocked('delayed_0800_slot');
  asOf = iso(generated);
  const core = {
    contractVersion: 'agentic-v1', snapshotId, ticker: '010060', tradeDate: date,
    source: 'observed', origin: 'direct_capture', asOf, capturedAt, availableAt, evidence,
  };
  const snapshot = {...core, contentSha256: sha256(canonicalJson(core))};
  const packetCoreValue = {
    contractVersion: 'agentic-v1', packetId: 'packet:' + snapshotId, ticker: '010060',
    tradeDate: date, sourceClass: 'observed', snapshotId,
    snapshotSha256: snapshot.contentSha256, asOf, generatedAt: asOf,
    evidenceIds: evidence.map(item => item.id),
  };
  const packet = {...packetCoreValue, contentSha256: sha256(canonicalJson(packetCoreValue))};
  if (!validateSnapshotV1(snapshot) || !validatePacketV1(packet, snapshot)) {
    await logBlocked(store, date, asOf, 'snapshot_contract_invalid');
    return blocked('snapshot_contract_invalid');
  }
  const stored = {
    id: snapshotId, snapshot, packet,
    ...(intakeId ? {intake_id: intakeId, runs_hash: digest([officialRun.run, searchRun.run])} : {}),
    source_version_ids: referenceRows.map(item => item.sourceVersionId),
    receipt_ids: referenceRows.map(item => item.receiptId),
    references: referenceRows,
    source_run_ids: [officialRun.run.id, searchRun.run.id],
    created_at: asOf,
  };
  const expired = new Error('delayed_0800_slot');
  const checkCreation = () => {
    const at = +clock();
    if (!(at >= generated && at <= slotStart(date) + MAX_SLOT_DELAY_MS)) throw expired;
  };
  let inserted;
  try {
    checkCreation();
    inserted = await store(MI_SNAPSHOTS, {on_conflict: 'id'}, {
      method: 'POST', body: JSON.stringify([stored]),
      prefer: 'resolution=ignore-duplicates,return=representation', beforeCommit: checkCreation,
    });
  } catch (error) {
    if (error === expired) return blocked(expired.message);
    throw error;
  }
  if (inserted.length && intakeId) {
    const at = +clock();
    if (!(generated <= at && at <= slotStart(date) + MAX_SLOT_DELAY_MS)) return blocked(expired.message);
    const proof = completion(stored, at);
    const [saved] = await store(MI_COMPLETIONS, {on_conflict: 'id'}, {
      method: 'POST', body: JSON.stringify([proof]), prefer: 'resolution=ignore-duplicates,return=representation',
    });
    if (!saved || canonicalJson(saved) !== canonicalJson(proof)) return blocked('snapshot_unconfirmed');
  }
  if (inserted.length) return {status: 'created', snapshot, packet};
  const [saved] = await store(MI_SNAPSHOTS, {id: 'eq.' + snapshotId, limit: 1});
  if (saved?.intake_id) return blocked('snapshot_already_sealed');
  if (saved?.id === snapshotId && saved.snapshot?.snapshotId === snapshotId
      && saved.snapshot.contentSha256 === snapshot.contentSha256
      && saved.snapshot.source === 'observed' && saved.snapshot.origin === 'direct_capture'
      && validateSnapshotV1(saved.snapshot) && saved.packet?.sourceClass === 'observed'
      && saved.packet.packetId === 'packet:' + snapshotId
      && validatePacketV1(saved.packet, saved.snapshot)) {
    return {status: 'exists', snapshot: saved.snapshot, packet: saved.packet};
  }
  return {status: 'conflict', reason: 'snapshot_already_sealed', snapshot: saved?.snapshot ?? null};
}

export function validatePointBObservedInput(input, asOf) {
  const date = input?.snapshot?.tradeDate;
  const start = Math.floor(micros(asOf) / 1000);
  if (input?.source !== 'observed' || !input.snapshot || !input.packet
      || !input.macro || !input.company || !isDate(date)) return {valid: false, reason: 'missing_observed_inputs'};
  if (input.snapshot.source !== 'observed' || input.snapshot.origin !== 'direct_capture'
      || !validateSnapshotV1(input.snapshot) || !validatePacketV1(input.packet, input.snapshot)) {
    return {valid: false, reason: 'invalid_snapshot_contract'};
  }
  const deadline = preopenDeadline(date);
  const seal = timestamp(input.snapshot.asOf);
  const macro = input.macro;
  const company = input.company;
  if (macro.phase !== 'preopen' || company.phase !== 'preopen'
      || macro.report_date !== date || company.report_date !== date
      || macro.reconstructed || company.reconstructed || Object.hasOwn(macro, 'executive_summary')
      || !Number.isFinite(start) || start < timestamp(input.snapshot.asOf) || !(start < deadline)
      || !(timestamp(macro.captured_at) <= seal && timestamp(macro.available_at) <= start
        && timestamp(macro.captured_at) <= timestamp(macro.available_at) && timestamp(company.collected_at) <= seal)
      || Object.hasOwn(company, 'available_at') && !(timestamp(company.collected_at) <= timestamp(company.available_at)
        && timestamp(company.available_at) <= start)
      || !Array.isArray(macro.indicators) || !macro.indicators.length
      || !macro.indicators.every(item => item && item.status === 'current'
        && Number.isFinite(item.value) && Number.isFinite(timestamp(item.capturedAt))
        && Number.isFinite(timestamp(item.availableAt)) && timestamp(item.capturedAt) <= timestamp(item.availableAt)
        && timestamp(item.availableAt) <= seal
        && (!item.publishedAt || Number.isFinite(timestamp(item.publishedAt)) && timestamp(item.publishedAt) <= timestamp(item.availableAt))
        && (!item.lastUpdatedAt || Number.isFinite(timestamp(item.lastUpdatedAt)) && timestamp(item.lastUpdatedAt) <= timestamp(item.availableAt))
        && (!item.observationDate || item.observationDate <= date)
        && (!item.observedAt || Number.isFinite(timestamp(item.observedAt))
          && timestamp(item.observedAt) <= timestamp(item.availableAt)))) {
    return {valid: false, reason: 'invalid_macro_evidence'};
  }
  if (!Array.isArray(company.sections) || !company.sections.length || !company.sections.every(section =>
    section && typeof section.summary === 'string' && section.summary.trim()
      && (!section.availableAt || timestamp(section.availableAt) <= timestamp(company.collected_at))
      && Array.isArray(section.sources)
      && section.sources.every(source => !source.reconstructed
        && (!source.publishedAt || timestamp(source.publishedAt) <= timestamp(company.collected_at))
        && (!source.lastUpdatedAt || timestamp(source.lastUpdatedAt) <= timestamp(company.collected_at))
        && (!source.capturedAt || timestamp(source.capturedAt) <= timestamp(source.availableAt))
        && (!source.date || source.date <= date)
        && (!source.availableAt || timestamp(source.availableAt) <= timestamp(company.collected_at))
        && (!source.publishedAt || !source.availableAt || timestamp(source.publishedAt) <= timestamp(source.availableAt))
        && (!source.lastUpdatedAt || !source.availableAt || timestamp(source.lastUpdatedAt) <= timestamp(source.availableAt))))) {
    return {valid: false, reason: 'invalid_company_evidence'};
  }
  return {valid: true, reason: null};
}

// Only a verified local publication can attest the projected request. JSON alone
// cannot carry this capability. A restarted replay must re-read the ledger.
const publications = new WeakMap();
function payloadHash(value) {
  return sha256(canonicalJson(JSON.parse(JSON.stringify(value))));
}

export function verifiedProjection({snapshot, packetRecord, macro, company}, projected = false) {
  const proof = publications.get(snapshot);
  if (!proof || !macro?.indicators?.length || !macro.indicators.every(item =>
    item.source === 'FRED' && item.receiptId && item.evidenceId && item.sourceVersionId)
    || !company?.sections?.some(section => section.id === 'company' && section.sources?.some(source =>
      source.receiptId && source.sourceVersionId && source.url?.startsWith('https://')
      && (source.kind === 'official_filing' || source.kind === 'perplexity_search'
        && /\b010060\b|\bOCI\s*Holdings\b|오씨아이홀딩스|OCI홀딩스/i.test(source.title + ' ' + source.excerpt)))))
    return false;
  return payloadHash({snapshot, packetRecord, macro, company}) === (projected ? proof.projected : proof.full);
}

export async function exportObservedPreopen(store, {date, asOf}) {
  if (!store.localRead) return readSnapshot(store, {date, asOf}, false);
  return store.localRead(async read => {
    const [claim] = read(MI_INTAKE, byId(key(date)));
    const [stored] = read(MI_SNAPSHOTS, byId('preopen:010060:' + date));
    if (!claim && !stored?.intake_id) return readSnapshot(read, {date, asOf});
    const rows = existingRows(read, date);
    const proof = claim?.status === 'published' && await publishedHashes(read, claim, rows, readSnapshot);
    if (!proof || !(micros(proof.asOf) <= micros(asOf))) {
      return {status: 'unavailable', reason: 'publication_unverified'};
    }
    const [macro, company] = rows.map(row => ({...row, asOf: proof.asOf, available_at: proof.asOf}));
    const snapshot = stored.snapshot, packetRecord = stored.packet;
    const result = {source: 'observed', snapshot, packet: packetRecord, macro, company};
    if (!validatePointBObservedInput(result, asOf).valid) return {status: 'unavailable', reason: 'invalid_publication_time'};
    const pick = (row, fields) => Object.fromEntries(fields.map(field => [field, row[field]]));
    publications.set(snapshot, {
      full: payloadHash({snapshot, packetRecord, macro, company}),
      projected: payloadHash({snapshot, packetRecord,
        macro: pick(macro, ['report_date','phase','reconstructed','captured_at','available_at','indicators']),
        company: pick(company, ['ticker','report_date','phase','reconstructed','collected_at','available_at','sections'])}),
    });
    return {status: 'ready', ...result};
  });
}

// Used only inside a transaction which validates the source and publication.
export const verifyIntakeRows = (read, claim, asOf, timing) => verifiedRows(read, claim, asOf, readSnapshot, timing);
export const verifyCommittedHashes = (read, claim, rows, timing) => committedHashes(read, claim, rows, readSnapshot, timing);
export const verifyPublishedHashes = (read, claim, rows, timing) => publishedHashes(read, claim, rows, readSnapshot, timing);

async function readSnapshot(store, {date, asOf}, verified = true) {
  if (!isDate(date)) return {status: 'unavailable', reason: 'invalid_date'};
  const start = timestamp(asOf);
  if (!Number.isFinite(start) || kstDate(start) !== date) return {status: 'unavailable', reason: 'not_same_session_date'};
  if (start >= preopenDeadline(date)) return {status: 'unavailable', reason: 'after_0850_deadline'};
  const [stored] = await store(MI_SNAPSHOTS, {id: 'eq.preopen:010060:' + date, limit: 1});
  if (!verified && stored?.intake_id) return {status: 'unavailable', reason: 'publication_unverified'};
  const snapshot = stored?.snapshot;
  const packet = stored?.packet;
  if (!stored || stored.id !== 'preopen:010060:' + date || !snapshot || !packet
      || snapshot.snapshotId !== stored.id || snapshot.tradeDate !== date
      || snapshot.source !== 'observed' || snapshot.origin !== 'direct_capture'
      || !validateSnapshotV1(snapshot) || packet.sourceClass !== 'observed'
      || packet.packetId !== 'packet:' + snapshot.snapshotId
      || !validatePacketV1(packet, snapshot) || start < timestamp(snapshot.asOf)) {
    return {status: 'unavailable', reason: 'observed_snapshot_missing_or_invalid'};
  }
  if (!Array.isArray(stored.references) || stored.references.length !== snapshot.evidence.length) {
    return {status: 'unavailable', reason: 'snapshot_reference_missing'};
  }
  const pairs = [];
  for (const ref of snapshot.evidence) {
    const reference = stored.references.find(item => item.evidenceId === ref.id);
    if (!reference) return {status: 'unavailable', reason: 'snapshot_reference_missing'};
    const [row] = await store(MI_EVIDENCE, {id: 'eq.' + reference.sourceVersionId, limit: 1});
    const [receipt] = await store(MI_RECEIPTS, {id: 'eq.' + reference.receiptId, limit: 1});
    if (!row || !receipt || !stored.source_run_ids?.includes(receipt.run_id)
        || row.evidence_id !== ref.id || row.content_hash !== ref.sha256
        || row.kind !== ref.kind || ref.availableAt !== receipt.available_at
        || !validEvidenceAt(row, receipt, date, timestamp(snapshot.asOf))) {
      return {status: 'unavailable', reason: 'snapshot_reference_missing'};
    }
    pairs.push({row, receipt});
  }
  const macroPairs = pairs.filter(({row}) => row.kind === 'official_macro');
  const companyPairs = pairs.filter(({row}) => row.kind === 'perplexity_search' || row.kind === 'official_filing');
  const indicators = macroPairs.map(({row, receipt}) => {
    const item = row.indicator;
    if (!item) return null;
    return {
      ...item, capturedAt: receipt.captured_at, availableAt: receipt.available_at,
      observedAt: item.observedAt ?? null, evidenceId: row.evidence_id, sourceVersionId: row.id,
      receiptId: receipt.id, runId: receipt.run_id, contentSha256: row.content_hash,
      lastUpdatedAt: row.last_updated_at || null, reconstructed: false,
      observedPrecision: item.observedAt ? 'timestamp' : 'date',
    };
  });
  if (!indicators.length || indicators.some(item => !item)) {
    return {status: 'unavailable', reason: 'invalid_indicator_version'};
  }
  const macro = {
    report_date: date, phase: 'preopen', reconstructed: false,
    captured_at: snapshot.capturedAt, available_at: snapshot.availableAt, indicators,
  };
  const searchReceipts = pairs.filter(({row}) => row.kind === 'perplexity_search')
    .map(({receipt}) => receipt);
  const companyReceivedAt = companyPairs.map(({receipt}) => receipt.available_at).sort().at(-1);
  const company = {
    ticker: '010060', report_date: date, phase: 'preopen', reconstructed: false,
    provider: 'Perplexity Search API + OpenDART', collected_at: companyReceivedAt,
    search_response_received_at: searchReceipts.map(item => item.available_at).sort().at(-1),
    sections: materializeSections(companyPairs),
  };
  const input = {source: 'observed', snapshot, packet, macro, company};
  const validation = validatePointBObservedInput(input, asOf);
  return validation.valid ? {status: 'ready', ...input}
    : {status: 'unavailable', reason: validation.reason};
}
