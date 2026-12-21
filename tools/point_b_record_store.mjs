import {bounds, sessions} from './krx_sessions_2026.mjs';
import {createHash, randomUUID} from 'node:crypto';
import {chmod, link, mkdir, open, readFile, readdir, realpath, stat, unlink} from 'node:fs/promises';
import path from 'node:path';
import {micros} from './point_b_cutoff.mjs';
import {prepareReplay} from '../dashboard/swing/policy-lab/runtime/market.mjs';
import {readAgentDecisions} from './agent_daily_decisions.mjs';
import {AGENT_VERSION, isAgentDay, validAgentDecision} from '../dashboard/swing/policy-lab/runtime/agentic-decisions.mjs';
import {compare, replayPaperDay} from './point_b_agentic.mjs';
import {readOrderPlans} from './agent_order_plans.mjs';
import {exportObservedPreopen, validatePacketV1, validateSnapshotV1} from './market_intelligence_preopen.mjs';
import {createPrismLocalReadStore} from './prism_local_store.mjs';

export const POINT_B_POLICY_V2 = 'point-b-research-v2';
export const POINT_B_BRIDGE_VERSION = 'point-b-bridge-v1';
export const POINT_B_PROOF_VERSION = 'point-b-source-proof-v1';
const MAX_RECORD_BYTES = 6_000_000;
const MAX_INPUT_BYTES = 256_000;
const SHA256 = /^[a-f0-9]{64}$/;
const L4_VERSION = /^L4-v[0-9]+:[a-f0-9]{64}$/;
const OPAQUE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const TICKER = '010060';

export class PointBBridgeError extends Error {
  constructor(code, status = 400) { super(code); this.code = code; this.status = status; }
}
const fail = (code, status = 400) => { throw new PointBBridgeError(code, status); };

export function isOpaqueId(value) {
  return typeof value === 'string' && OPAQUE_ID.test(value)
    && !value.includes('..') && !value.includes('/') && !value.includes('\\');
}
export function canonicalJson(value) {
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  if (value && typeof value === 'object') return '{' + Object.keys(value).sort()
    .map(key => JSON.stringify(key) + ':' + canonicalJson(value[key])).join(',') + '}';
  return JSON.stringify(value);
}
export const sha256 = value => createHash('sha256').update(value).digest('hex');
export function sourceProofDigest(proof) {
  const {attestationSha256: _ignored, ...core} = proof ?? {};
  return sha256(canonicalJson(core));
}
export function hasSnapshotPacketLink(row, refs) {
  return (row?.snapshotId ?? row?.snapshot_id) === refs.snapshotId
    && (row?.packetId ?? row?.packet_id) === refs.packetId
    && (row?.packetSha256 ?? row?.packet_sha256) === refs.packetSha256;
}
function rootPath(root) {
  const value = root ?? process.env.PRISM_STORAGE_ROOT;
  if (typeof value !== 'string' || !value.trim() || !path.isAbsolute(value.trim())) fail('STORAGE_ROOT_REQUIRED', 503);
  return path.resolve(value.trim());
}
function recordPath(root, kind, id) {
  if (!['packet', 'attestation', 'result'].includes(kind) || !isOpaqueId(id)) fail('INVALID_ID');
  const directory = path.join(root, 'point-b-v2', kind + 's');
  return {directory, file: path.join(directory, sha256(id) + '.json')};
}
const inside = (root, candidate) => candidate === root || candidate.startsWith(root + path.sep);

async function readEnvelope(file, kind, id) {
  let raw;
  try {
    const info = await stat(file);
    if (!info.isFile() || info.size > MAX_RECORD_BYTES) fail('RECORD_CORRUPT', 503);
    raw = await readFile(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    if (error instanceof PointBBridgeError) throw error;
    fail('RECORD_READ_FAILED', 503);
  }
  let envelope;
  try { envelope = JSON.parse(raw); } catch { fail('RECORD_CORRUPT', 503); }
  if (envelope?.kind !== kind || envelope?.id !== id || !envelope.payload
      || typeof envelope.payload !== 'object' || Array.isArray(envelope.payload)
      || envelope.contentSha256 !== sha256(canonicalJson(envelope.payload))) fail('RECORD_CORRUPT', 503);
  return envelope;
}
async function privateDir(directory) {
  await mkdir(directory, {recursive: true, mode: 0o700});
  await chmod(directory, 0o700);
}
export function createPointBRecordStore({root} = {}) {
  const base = rootPath(root);
  return {
    root: base,
    async get(kind, id) { return readEnvelope(recordPath(base, kind, id).file, kind, id); },
    async list(kind) {
      if (!['packet', 'attestation', 'result'].includes(kind)) fail('INVALID_ID');
      const directory = path.join(base, 'point-b-v2', kind + 's');
      let entries;
      try { entries = await readdir(directory, {withFileTypes: true}); }
      catch (error) {
        if (error.code === 'ENOENT') return [];
        fail('RECORD_READ_FAILED', 503);
      }
      const files = entries.filter(entry => entry.isFile() && /^[a-f0-9]{64}\.json$/.test(entry.name));
      if (files.length > 4096) fail('RESULT_SELECTION_TOO_LARGE', 503);
      const records = [];
      for (const entry of files) {
        const file = path.join(directory, entry.name);
        let envelope;
        try {
          const info = await stat(file);
          if (!info.isFile() || info.size > MAX_RECORD_BYTES) fail('RECORD_CORRUPT', 503);
          envelope = JSON.parse(await readFile(file, 'utf8'));
        } catch (error) {
          if (error instanceof PointBBridgeError) throw error;
          fail('RECORD_CORRUPT', 503);
        }
        if (envelope?.kind !== kind || !isOpaqueId(envelope.id)
            || recordPath(base, kind, envelope.id).file !== file || !envelope.payload
            || typeof envelope.payload !== 'object' || Array.isArray(envelope.payload)
            || envelope.contentSha256 !== sha256(canonicalJson(envelope.payload))) fail('RECORD_CORRUPT', 503);
        records.push(envelope);
      }
      return records;
    },
    async put(kind, id, value) {
      const {directory, file} = recordPath(base, kind, id);
      let serialized, payload;
      try {
        serialized = JSON.stringify(value);
        if (!serialized || Buffer.byteLength(serialized) > MAX_RECORD_BYTES) fail('INVALID_RECORD');
        payload = JSON.parse(serialized);
      } catch (error) {
        if (error instanceof PointBBridgeError) throw error;
        fail('INVALID_RECORD');
      }
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) fail('INVALID_RECORD');
      const envelope = {kind, id, payload, contentSha256: sha256(canonicalJson(payload))};
      await privateDir(directory);
      const temporary = file + '.' + randomUUID() + '.tmp';
      let handle;
      try {
        handle = await open(temporary, 'wx', 0o600);
        await handle.writeFile(JSON.stringify(envelope), 'utf8');
        await handle.sync();
        await handle.close(); handle = null;
        await link(temporary, file);
        return {...envelope, created: true};
      } catch (error) {
        if (handle) await handle.close().catch(() => {});
        if (error.code === 'EEXIST') {
          const existing = await readEnvelope(file, kind, id);
          if (existing?.contentSha256 === envelope.contentSha256) return {...existing, created: false};
          fail('IDEMPOTENCY_CONFLICT', 409);
        }
        if (error instanceof PointBBridgeError) throw error;
        fail('RECORD_WRITE_FAILED', 503);
      } finally { await unlink(temporary).catch(() => {}); }
    },
    async readInputFile(filePath) {
      if (typeof filePath !== 'string' || !filePath.trim()) fail('INPUT_PATH_INVALID');
      const inputs = path.join(base, 'point-b-v2', 'inputs');
      await privateDir(inputs);
      try {
        const candidate = path.isAbsolute(filePath) ? path.resolve(filePath) : path.resolve(inputs, filePath);
        const resolved = await realpath(candidate);
        const realInputs = await realpath(inputs);
        if (!inside(realInputs, resolved) || resolved === realInputs) fail('INPUT_PATH_INVALID');
        const info = await stat(resolved);
        if (!info.isFile() || info.size > MAX_INPUT_BYTES) fail('INPUT_FILE_INVALID');
        return JSON.parse(await readFile(resolved, 'utf8'));
      } catch (error) {
        if (error instanceof PointBBridgeError) throw error;
        if (error instanceof SyntaxError) fail('INPUT_JSON_INVALID');
        if (error.code === 'ENOENT') fail('INPUT_FILE_NOT_FOUND', 404);
        fail('INPUT_FILE_INVALID');
      }
    },
  };
}

export async function lookupDataset(store, datasetId) {
  if (!SHA256.test(datasetId ?? '')) fail('INVALID_DATASET_ID');
  const [row] = await store('prism_minute_datasets', {
    id: 'eq.' + datasetId, ticker: 'eq.' + TICKER, select: 'id,ticker,dataset', limit: 1,
  });
  if (!row || row.id !== datasetId || row.ticker !== TICKER || row.dataset?.ticker !== TICKER
      || sha256(JSON.stringify(row.dataset)) !== datasetId) return null;
  return row.dataset;
}
function validDate(value) { return typeof value === 'string' && isAgentDay(value); }
function validateRequest(input) {
  const allowed = new Set(['contractVersion','ticker','datasetId','policyVersion','scope','stress','artifacts','resultId']);
  if (!input || typeof input !== 'object' || Array.isArray(input)
      || Object.keys(input).some(key => !allowed.has(key))
      || input.contractVersion !== POINT_B_BRIDGE_VERSION || input.ticker !== TICKER
      || input.policyVersion !== POINT_B_POLICY_V2 || !SHA256.test(input.datasetId ?? '')
      || !['all','validation'].includes(input.scope) || typeof input.stress !== 'boolean'
      || (input.resultId !== undefined && !isOpaqueId(input.resultId))
      || (input.artifacts !== undefined && (!input.artifacts || typeof input.artifacts !== 'object' || Array.isArray(input.artifacts)))) {
    fail('INVALID_REQUEST');
  }
  if (Buffer.byteLength(JSON.stringify(input)) > MAX_INPUT_BYTES) fail('INVALID_REQUEST', 413);
  for (const [date, refs] of Object.entries(input.artifacts ?? {})) {
    if (!validDate(date) || !refs || typeof refs !== 'object' || Array.isArray(refs)
        || Object.keys(refs).some(key => !['packetId','attestationId'].includes(key))
        || !isOpaqueId(refs.packetId) || !isOpaqueId(refs.attestationId)) fail('INVALID_ARTIFACT_REFERENCE');
  }
  return input;
}
function proofMatches(proof, packet, refs, datasetId, date) {
  return proof?.contractVersion === POINT_B_PROOF_VERSION && proof.policyVersion === POINT_B_POLICY_V2
    && proof.tradeDate === date && proof.packetRecordId === refs.packetId
    && proof.datasetId === datasetId && proof.datasetSha256 === datasetId
    && proof.recordSha256 === sha256(canonicalJson(packet))
    && proof.attestationSha256 === sourceProofDigest(proof);
}
const rowHashMatches = (row, hash) => SHA256.test(hash ?? '') && sha256(canonicalJson(row)) === hash;

async function verifyObserved({packet, proof, refs, datasetId, date, store}, readers = {}) {
  const snapshot = packet?.snapshot, packetRecord = packet?.packetRecord;
  if (!proofMatches(proof, packet, refs, datasetId, date) || proof.classification !== 'observed'
      || packet?.source !== 'observed' || packet.policyVersion !== POINT_B_POLICY_V2
      || packet.providerOrigin !== 'direct_provider'
      || !validateSnapshotV1(snapshot) || !validatePacketV1(packetRecord, snapshot)
      || snapshot.source !== 'observed' || snapshot.origin !== 'direct_capture'
      || packetRecord.packetId !== proof.packetId || packetRecord.snapshotId !== snapshot.snapshotId
      || snapshot.snapshotId !== proof.snapshotId || snapshot.contentSha256 !== proof.snapshotSha256
      || packetRecord.contentSha256 !== proof.packetSha256
      || packetRecord.snapshotSha256 !== snapshot.contentSha256) return {ok:false, reason:'SOURCE_ATTESTATION_INVALID'};
  if (!proof.a1 || proof.a1.version !== AGENT_VERSION || proof.a1.mode !== 'observed'
      || !SHA256.test(proof.a1.rowSha256 ?? '') || !proof.l4
      || !L4_VERSION.test(proof.l4.version ?? '') || proof.l4.mode !== 'observed'
      || !SHA256.test(proof.l4.rowSha256 ?? '')) return {ok:false, reason:'S3_REFERENCE_INVALID'};
  let a1Rows, l4Rows;
  try {
    [a1Rows, l4Rows] = await Promise.all([
      (readers.readAgentDecisions ?? readAgentDecisions)(store, TICKER, {start:date, end:date, mode:'observed', version:proof.a1.version}),
      (readers.readOrderPlans ?? readOrderPlans)(store, TICKER, proof.l4.version, {start:date, end:date, mode:'observed'}),
    ]);
  } catch { return {ok:false, reason:'S3_LOOKUP_UNAVAILABLE'}; }
  const a1 = a1Rows.find(row => rowHashMatches(row, proof.a1.rowSha256));
  const l4 = l4Rows.find(row => rowHashMatches(row, proof.l4.rowSha256));
  if (!a1 || !l4) return {ok:false, reason:'S3_RECORD_MISSING'};
  const sourceRefs = {snapshotId:proof.snapshotId, packetId:proof.packetId, packetSha256:proof.packetSha256};
  if (![a1.request_sha256, a1.response_sha256, l4.request_sha256, l4.response_sha256]
      .every(value => SHA256.test(value ?? ''))) return {ok:false, reason:'S3_HASH_LINEAGE_MISSING'};
  if (!validAgentDecision(a1, TICKER, 'observed', AGENT_VERSION) || a1.target_date !== date
      || a1.version !== proof.a1.version || !hasSnapshotPacketLink(a1, sourceRefs)
      || l4.ticker !== TICKER || l4.target_date !== date || l4.version !== proof.l4.version
      || l4.mode !== 'observed' || !l4.opinion || !hasSnapshotPacketLink(l4, sourceRefs)) {
    return {ok:false, reason:'S3_SNAPSHOT_LINK_MISSING'};
  }
  // Both linked, hash-verified records must describe the same information cutoff.
  if (micros(l4.as_of) !== micros(a1.as_of) || !(micros(packet.asOf) >= micros(a1.as_of)))
    return {ok:false, reason:'S3_AS_OF_INVALID'};
  let exported;
  try { exported = await (readers.exportObservedPreopen ?? exportObservedPreopen)(store, {date, asOf:a1.as_of}); }
  catch { return {ok:false, reason:'S1_EXPORT_UNAVAILABLE'}; }
  if (exported.status !== 'ready' || canonicalJson(exported.snapshot) !== canonicalJson(snapshot)
      || canonicalJson(exported.packet) !== canonicalJson(packetRecord)) return {ok:false, reason:'S1_EXPORT_UNAVAILABLE'};
  if (exported.macro?.intakeId) {
    if (micros(packet.asOf) !== micros(a1.as_of)) return {ok:false, reason:'S3_AS_OF_INVALID'};
    for (const [actual, expected, fields] of [
      [packet.macro, exported.macro, ['report_date','phase','reconstructed','captured_at','available_at','indicators']],
      [packet.company, exported.company, ['ticker','report_date','phase','reconstructed','collected_at','available_at','sections']],
    ]) {
      if (fields.some(field => canonicalJson(actual?.[field]) !== canonicalJson(expected[field])))
        return {ok:false, reason:'S1_EXPORT_UNAVAILABLE'};
    }
  }
  return {ok:true, reason:null, snapshot:exported.snapshot};
}
function verifySynthetic({packet, proof, refs, datasetId, date}) {
  return proofMatches(proof, packet, refs, datasetId, date)
    && proof.classification === 'synthetic_fixture' && packet?.source === 'synthetic'
    && packet.policyVersion === POINT_B_POLICY_V2
    ? {ok:true, reason:null} : {ok:false, reason:'FIXTURE_PROOF_INVALID'};
}
async function verifyProof(args, readers) {
  if (!args.packet || typeof args.packet !== 'object' || Array.isArray(args.packet)
      || !args.proof || typeof args.proof !== 'object' || Array.isArray(args.proof)) return {ok:false,reason:'MISSING_LOCAL_RECORD'};
  if (args.packet.source === 'synthetic') return verifySynthetic(args);
  if (args.packet.source === 'observed') {
    if (!args.store.localRead) return verifyObserved(args, readers);
    // Keep the two decision lookups and publication proof on one SQLite snapshot.
    return args.store.localRead(read => {
      const store = Object.assign((...params) => read(...params), {localRead: operation => operation(read)});
      return verifyObserved({...args, store}, readers);
    });
  }
  return {ok:false, reason:'NON_DIRECT_SOURCE'};
}

// Filter before preparing daily context. Extended hours must not set tomorrow's anchor.
export function prepareKrxReplay(dataset) {
  const regular = dataset.sessions.map(([date, rows]) => {
    const {open, close} = bounds(date);
    const bars = rows.filter(([time]) => {
      if (!/^([01]\d|2[0-3])[0-5]\d00$/.test(time)) fail('DATASET_INVALID',422);
      const minute = +time.slice(0,2)*60 + +time.slice(2,4);
      return minute >= open && minute <= close;
    });
    if (date === '2026-11-19' && (!bars.some(row => row[0] === '100000')
        || !bars.some(row => row[0] === '161900'))) fail('DATASET_INVALID',422);
    return [date,bars];
  });
  return prepareReplay({...dataset,sessions:regular});
}

export async function runPointBReplayRequest(input, options = {}) {
  const request = validateRequest(input);
  const root = rootPath(options.root);
  const store = options.store ?? createPrismLocalReadStore({root});
  const records = options.recordStore ?? createPointBRecordStore({root});
  const dataset = await (options.loadDataset ?? (id => lookupDataset(store, id)))(request.datasetId);
  if (!dataset) fail('DATASET_NOT_FOUND', 404);
  if (dataset.ticker !== TICKER || sha256(JSON.stringify(dataset)) !== request.datasetId) fail('DATASET_HASH_MISMATCH', 422);
  let prepared;
  try { prepared = prepareKrxReplay(dataset); } catch { fail('DATASET_INVALID', 422); }
  const days = request.scope === 'validation' ? prepared.validation : [...prepared.search, ...prepared.validation];
  if (!days.length) fail('DATASET_INVALID', 422);
  const dates = new Set(days.map(day => day.date));
  if (Object.keys(request.artifacts ?? {}).some(date => !dates.has(date))) fail('ARTIFACT_DATE_MISMATCH');
  const packets = {}, sourceProof = {};
  for (const day of days) {
    const refs = request.artifacts?.[day.date];
    if (!refs) { sourceProof[day.date] = {status:'UNVERIFIED',reason:'MISSING_ARTIFACT_REFERENCE'}; continue; }
    const [packetEnvelope, proofEnvelope] = await Promise.all([
      records.get('packet', refs.packetId), records.get('attestation', refs.attestationId),
    ]);
    if (!packetEnvelope) { sourceProof[day.date] = {status:'UNVERIFIED',reason:'MISSING_PACKET_RECORD'}; continue; }
    if (!proofEnvelope) { sourceProof[day.date] = {status:'UNVERIFIED',reason:'MISSING_SOURCE_ATTESTATION'}; continue; }
    const checked = await verifyProof({
      packet:packetEnvelope.payload, proof:proofEnvelope.payload, refs,
      datasetId:request.datasetId, date:day.date, store,
    }, options.sourceReaders);
    if (!checked.ok) {
      sourceProof[day.date] = {status:'UNVERIFIED',reason:checked.reason,packetRecordId:refs.packetId,attestationId:refs.attestationId};
      continue;
    }
    packets[day.date] = checked.snapshot ? {...packetEnvelope.payload, snapshot:checked.snapshot} : packetEnvelope.payload;
    sourceProof[day.date] = {
      status:packetEnvelope.payload.source === 'synthetic' ? 'SYNTHETIC_FIXTURE' : 'VERIFIED_OBSERVED',
      packetRecordId:refs.packetId, attestationId:refs.attestationId,
    };
  }
  const result = await compare(days, packets, {stress:request.stress, policyVersion:request.policyVersion});
  const statuses = Object.values(sourceProof);
  const frozenDates = sessions.filter(date => date <= '2026-12-14');
  const exactSessions = new Set(days.filter(day => {
    const {open, continuousLast, close} = bounds(day.date);
    return day.bars[0].minute === open && day.bars.at(-1).minute === close
      && day.bars.some(bar => bar.minute === continuousLast) && day.priorCompleteClose > 0;
  }).map(day => day.date));
  const missingDates = frozenDates.filter(date => !exactSessions.has(date) || sourceProof[date]?.status !== 'VERIFIED_OBSERVED'
    || !result.audit.some(row => row.date === date && row.plan && !row.synthetic));
  const freeze = {start:frozenDates[0],end:frozenDates.at(-1),expected:frozenDates.length,missingDates,
    status:!missingDates.length && days.length === frozenDates.length && result.coverage.status === 'ON'
      ? 'VERIFIED_OBSERVED' : 'UNVERIFIED'};
  freeze.net = freeze.status === 'VERIFIED_OBSERVED' ? result.on.net : null;
  freeze.equity = freeze.status === 'VERIFIED_OBSERVED' ? result.on.equity : null;
  const output = {
    contractVersion:'point-b-replay-result-v1', policyVersion:request.policyVersion,
    ticker:request.ticker, datasetId:request.datasetId, scope:request.scope, stress:request.stress,
    onEligibility:statuses.length === days.length && result.coverage.status === 'ON'
      && result.coverage.observed === days.length
      && statuses.every(item => item.status === 'VERIFIED_OBSERVED')
      ? 'VERIFIED_OBSERVED' : 'UNVERIFIED',
    freeze, sourceProof, ...result, ...(request.resultId ? {resultId:request.resultId} : {}),
  };
  if (request.resultId) await records.put('result', request.resultId, output);
  return output;
}

export async function getPointBReplayResult(recordStore, id) {
  if (!isOpaqueId(id)) fail('INVALID_ID');
  const envelope = await recordStore.get('result', id);
  return envelope?.payload ?? null;
}


export async function readPaperDay(root, date, datasetId) {
  if (!validDate(date) || !SHA256.test(datasetId)) fail('INVALID_REQUEST');
  return createPrismLocalReadStore({root}).localRead(async read => {
    const dataset = await lookupDataset(read,datasetId);
    if (!dataset) fail('DATASET_NOT_FOUND',404);
    const prepared = prepareKrxReplay(dataset);
    const day = [...prepared.search,...prepared.validation].find(row => row.date === date);
    if (!day) fail('MISSING_SESSION',404);
    try { return await replayPaperDay(read,day); }
    catch { fail('PAPER_UNVERIFIED',422); }
  });
}
