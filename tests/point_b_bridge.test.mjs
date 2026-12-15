import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname, join, relative, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createLocalDashboardServer} from '../server/local-dashboard.mjs';
import {createPointBReplayController} from '../dashboard/swing/policy-lab/agentic-decision-view.mjs';
import {closePrismLocalStores, requestDatasets, requestTable} from '../tools/prism_local_store.mjs';
import {
  canonicalJson, createPointBRecordStore, hasSnapshotPacketLink, POINT_B_BRIDGE_VERSION,
  POINT_B_POLICY_V2, POINT_B_PROOF_VERSION, runPointBReplayRequest, sha256, sourceProofDigest,
} from '../tools/point_b_record_store.mjs';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const cli = join(rootDir, 'tools', 'point_b_agentic_cli.mjs');
const date1 = '2026-12-07';
const date2 = '2026-12-08';

function marketDataset() {
  const bars = [
    ['090000',100000,101000,99000,100000,100],
    ['151900',100000,101000,99000,100000,100],
  ];
  return {
    version:1, ticker:'010060', validationStart:date2,
    sessions:[[date1,structuredClone(bars)],[date2,structuredClone(bars)]],
  };
}

function syntheticPacket(date) {
  const at = value => date + 'T08:' + value + '+09:00';
  const opinion = {action:'ALLOW',rationale:'fixture only',evidence_ids:['macro:X','company:company']};
  return {
    source:'synthetic', policyVersion:POINT_B_POLICY_V2, asOf:at('45:00'),
    macro:{
      phase:'preopen', report_date:date, captured_at:at('35:00'), available_at:at('35:00'),
      indicators:[{id:'X',observedAt:at('35:00'),availableAt:at('35:00'),value:1,status:'current',label:'fixture'}],
    },
    company:{
      ticker:'010060',phase:'preopen',report_date:date,collected_at:at('35:00'),
      sections:[{id:'company',summary:'fixture'}],
    },
    a1:{
      sent:at('45:00'),completed:at('45:06'),
      text:JSON.stringify({...opinion,market:'fixture',company:'fixture',sector:'fixture'}),
    },
    l4:{
      sent:at('45:07'),completed:at('45:14'),
      text:JSON.stringify({...opinion,weights:[31,29,10,10,10,10,0],entryFactor:1,spacingFactor:1.2,
        targetFactors:[0.95,1,1.05]}),
    },
  };
}

function fixtureProof({packetId, datasetId, packet}) {
  const proof = {
    contractVersion:POINT_B_PROOF_VERSION, classification:'synthetic_fixture',
    policyVersion:POINT_B_POLICY_V2, tradeDate:date2, packetRecordId:packetId,
    datasetId, datasetSha256:datasetId, recordSha256:sha256(canonicalJson(packet)),
  };
  proof.attestationSha256 = sourceProofDigest(proof);
  return proof;
}

async function withWorkspace(callback) {
  const root = await mkdtemp(join(tmpdir(),'point-b-bridge-'));
  const home = join(root,'home'), temp = join(root,'tmp'), storage = join(root,'storage');
  await Promise.all([mkdir(home,{recursive:true}),mkdir(temp,{recursive:true}),mkdir(storage,{recursive:true})]);
  const previous = process.env.PRISM_STORAGE_ROOT;
  process.env.PRISM_STORAGE_ROOT = storage;
  try { return await callback({root,home,temp,storage}); }
  finally {
    closePrismLocalStores();
    if (previous === undefined) delete process.env.PRISM_STORAGE_ROOT;
    else process.env.PRISM_STORAGE_ROOT = previous;
    await rm(root,{recursive:true,force:true});
  }
}

async function storageSnapshot(root) {
  const files = [];
  async function visit(directory) {
    for (const entry of await readdir(directory,{withFileTypes:true})) {
      const file = join(directory,entry.name);
      if (entry.isDirectory()) await visit(file);
      else {
        const info = await stat(file, {bigint: true});
        files.push([relative(root,file), {
          content: (await readFile(file)).toString('base64'),
          device: info.dev.toString(), inode: info.ino.toString(), mode: info.mode.toString(),
          size: info.size.toString(), mtimeNs: info.mtimeNs.toString(), ctimeNs: info.ctimeNs.toString(),
        }]);
      }
    }
  }
  await visit(root);
  return files.sort(([a],[b]) => a.localeCompare(b));
}

function changedStorageFiles(before, after) {
  const left = new Map(before.map(([file, state]) => [file, JSON.stringify(state)]));
  const right = new Map(after.map(([file, state]) => [file, JSON.stringify(state)]));
  return [...new Set([...left.keys(), ...right.keys()])]
    .filter(file => left.get(file) !== right.get(file)).sort();
}
test('opaque IDs reject paths and source links are required on S3 rows', () => {
  assert.equal(hasSnapshotPacketLink({
    ticker:'010060',target_date:date2,version:'A1-v2',mode:'observed',
    request_sha256:'a'.repeat(64),response_sha256:'b'.repeat(64),
  },{snapshotId:'snapshot:1',packetId:'packet:1',packetSha256:'c'.repeat(64)}),false);
});

test('record writes are idempotent, tamper checked, and conflicting reuse fails', async () => withWorkspace(async ({storage}) => {
  const records = createPointBRecordStore({root:storage});
  const first = await records.put('packet','fixture:packet',{source:'synthetic'});
  const retry = await records.put('packet','fixture:packet',{source:'synthetic'});
  assert.equal(first.created,true);
  assert.equal(retry.created,false);
  await assert.rejects(records.put('packet','../escape',{source:'synthetic'}),/INVALID_ID/);
  await assert.rejects(records.put('packet','fixture:packet',{source:'observed'}),/IDEMPOTENCY_CONFLICT/);
  assert.equal((await records.get('packet','fixture:packet')).payload.source,'synthetic');
  const recordFile = join(storage,'point-b-v2','packets',sha256('fixture:packet') + '.json');
  const envelope = JSON.parse(await readFile(recordFile,'utf8'));
  envelope.payload.source = 'tampered';
  await writeFile(recordFile,JSON.stringify(envelope));
  await assert.rejects(records.get('packet','fixture:packet'),/RECORD_CORRUPT/);
}));

test('failed record directory creation leaves no partial artifact', async () => withWorkspace(async ({root}) => {
  const blockedRoot = join(root,'blocked-storage');
  const directory = join(blockedRoot,'point-b-v2');
  await mkdir(directory,{recursive:true});
  await writeFile(join(directory,'packets'),'occupied');
  const blocked = createPointBRecordStore({root:blockedRoot});
  await assert.rejects(blocked.put('packet','packet:blocked',{source:'synthetic'}));
  assert.deepEqual(await readdir(directory),['packets']);
}));

test('CLI and local API replay the same v2 fixture through the shared engine', async () => withWorkspace(async ({home,temp,storage}) => {
  const dataset = marketDataset();
  const datasetId = sha256(JSON.stringify(dataset));
  await requestDatasets({on_conflict:'id'},{
    method:'POST',body:JSON.stringify({id:datasetId,ticker:'010060',dataset}),
    prefer:'resolution=ignore-duplicates',
  },{root:storage});
  const records = createPointBRecordStore({root:storage});
  const packetId = 'packet:fixture-20261208';
  const attestationId = 'proof:fixture-20261208';
  const packet = syntheticPacket(date2);
  const proof = fixtureProof({packetId,datasetId,packet});
  const input = {
    contractVersion:POINT_B_BRIDGE_VERSION,ticker:'010060',datasetId,
    policyVersion:POINT_B_POLICY_V2,scope:'validation',stress:false,
    resultId:'result:fixture-20261208',
    artifacts:{[date2]:{packetId,attestationId}},
  };
  const inputs = join(storage,'point-b-v2','inputs');
  await mkdir(inputs,{recursive:true});
  const packetFile = join(inputs,'packet.json');
  const proofFile = join(inputs,'proof.json');
  const requestFile = join(inputs,'request.json');
  await Promise.all([
    writeFile(packetFile,JSON.stringify(packet)),
    writeFile(proofFile,JSON.stringify(proof)),
    writeFile(requestFile,JSON.stringify(input)),
  ]);
  const childEnv = {
    PATH:process.env.PATH, HOME:home, TMPDIR:temp, PRISM_STORAGE_ROOT:storage,
    LANG:'C.UTF-8',
  };
  const importedPacket = spawnSync(process.execPath,[cli,'import-packet','--id',packetId,'--input-file',packetFile],
    {cwd:rootDir,env:childEnv,encoding:'utf8'});
  assert.equal(importedPacket.status,0,importedPacket.stderr);
  const importedProof = spawnSync(process.execPath,[cli,'import-attestation','--id',attestationId,'--input-file',proofFile],
    {cwd:rootDir,env:childEnv,encoding:'utf8'});
  assert.equal(importedProof.status,0,importedProof.stderr);
  const deniedPath = spawnSync(process.execPath,[cli,'replay','--input-file','/etc/passwd'],
    {cwd:rootDir,env:childEnv,encoding:'utf8'});
  assert.equal(deniedPath.status,1);
  assert.match(deniedPath.stderr.trim(),/INPUT_PATH_INVALID$/);
  const previewInput = {...input};
  delete previewInput.resultId;
  const previewFile = join(inputs,'preview.json');
  await writeFile(previewFile,JSON.stringify(previewInput));
  const resultsBeforeCliPreview = (await records.list('result')).length;
  const cliPreviewRun = spawnSync(process.execPath,[cli,'replay','--input-file',previewFile],
    {cwd:rootDir,env:childEnv,encoding:'utf8'});
  assert.equal(cliPreviewRun.status,0,cliPreviewRun.stderr);
  const cliPreview = JSON.parse(cliPreviewRun.stdout);
  assert.equal((await records.list('result')).length,resultsBeforeCliPreview);

  const cliRun = spawnSync(process.execPath,[cli,'replay','--input-file',requestFile],
    {cwd:rootDir,env:childEnv,encoding:'utf8'});
  assert.equal(cliRun.status,0,cliRun.stderr);
  const cliResult = JSON.parse(cliRun.stdout);

  const server = createLocalDashboardServer();
  await new Promise((resolveListen,reject) => {
    server.once('error',reject);
    server.listen(0,'127.0.0.1',resolveListen);
  });
  const address = server.address();
  const url = 'http://127.0.0.1:' + address.port + '/api/point-b-replay';
  try {
    const page = await fetch(new URL('/',url));
    assert.equal(page.status,200);
    assert.match(page.headers.get('content-type') ?? '',/text\/html/);
    const response = await fetch(url,{
      method:'POST',headers:{origin:new URL(url).origin,'content-type':'application/json'},
      body:JSON.stringify(input),
    });
    assert.equal(response.status,200);
    const apiResult = await response.json();
    assert.deepEqual(apiResult,cliResult);
    assert.equal(apiResult.policyVersion,POINT_B_POLICY_V2);
    assert.equal(apiResult.coverage.status,'SYNTHETIC');
    assert.equal(apiResult.on.net,null);
    assert.equal(apiResult.difference,null);
    assert.equal(apiResult.onEligibility,'UNVERIFIED');
    assert.equal(apiResult.sourceProof[date2].status,'SYNTHETIC_FIXTURE');

    const previousPublicOrigin = process.env.PRISM_LOCAL_PUBLIC_ORIGIN;
    process.env.PRISM_LOCAL_PUBLIC_ORIGIN = 'https://prism.example.invalid';
    try {
      const beforeOriginRequests = await storageSnapshot(storage);
      const deniedOrigin = await fetch(url, {
        method:'POST',
        headers:{origin:'https://attacker.example.invalid','content-type':'application/json',
          'x-forwarded-host':'prism.example.invalid'},
        body:JSON.stringify({...input,resultId:'result:blocked-origin'}),
      });
      assert.equal(deniedOrigin.status,403);
      assert.deepEqual(await storageSnapshot(storage),beforeOriginRequests);

      const publicPreviewInput = {...input};
      delete publicPreviewInput.resultId;
      const approvedOrigin = await fetch(url, {
        method:'POST',
        headers:{origin:'https://prism.example.invalid','content-type':'application/json',
          'x-forwarded-host':'attacker.example.invalid'},
        body:JSON.stringify(publicPreviewInput),
      });
      assert.equal(approvedOrigin.status,200);
      const publicResult = await approvedOrigin.json();
      assert.equal(publicResult.coverage.status,'SYNTHETIC');
      assert.equal(publicResult.on.net,null);
      assert.equal(publicResult.difference,null);
      assert.deepEqual(await storageSnapshot(storage),beforeOriginRequests);
    } finally {
      if (previousPublicOrigin === undefined) delete process.env.PRISM_LOCAL_PUBLIC_ORIGIN;
      else process.env.PRISM_LOCAL_PUBLIC_ORIGIN = previousPublicOrigin;
    }

    const beforeRead = await storageSnapshot(storage);
    const saved = await fetch(url + '?resultId=' + encodeURIComponent(input.resultId));
    assert.equal(saved.status,200);
    assert.deepEqual(await saved.json(),apiResult);
    assert.deepEqual(await storageSnapshot(storage),beforeRead);

    const beforeSelectionRead = await storageSnapshot(storage);
    const selected = await fetch(url + '?scope=validation&stress=false');
    assert.equal(selected.status,200);
    assert.deepEqual(await selected.json(),apiResult);
    assert.deepEqual(await storageSnapshot(storage),beforeSelectionRead);

    const apiBodies = [];
    const controller = createPointBReplayController(async (path,options) => {
      const headers = new Headers(options?.headers);
      if (options?.method === 'POST') headers.set('origin',new URL(url).origin);
      const response = await fetch(new URL('/api/' + path,new URL(url).origin),{...options,headers});
      apiBodies.push(await response.clone().json());
      return response;
    });
    const beforeControllerRead = await storageSnapshot(storage);
    const resultsBeforeUiRead = (await records.list('result')).length;
    const uiRead = await controller.read({scope:'validation',stress:false});
    assert.equal(uiRead.record.status,'SYNTHETIC');
    assert.deepEqual(await storageSnapshot(storage),beforeControllerRead);
    const uiReplay = await controller.replay({scope:'validation',stress:false});
    assert.equal(uiReplay.record.persisted,false);
    assert.deepEqual(apiBodies.at(-1),cliPreview);
    assert.equal((await records.list('result')).length,resultsBeforeUiRead);

    const noSourceInput = {...input,resultId:'result:unproven-20261208',artifacts:{}};
    const noSourceFile = join(inputs,'request-no-source.json');
    await writeFile(noSourceFile,JSON.stringify(noSourceInput));
    const cliNoSource = spawnSync(process.execPath,[cli,'replay','--input-file',noSourceFile],
      {cwd:rootDir,env:childEnv,encoding:'utf8'});
    assert.equal(cliNoSource.status,0,cliNoSource.stderr);
    const noSourceResponse = await fetch(url,{
      method:'POST',headers:{origin:new URL(url).origin,'content-type':'application/json'},
      body:JSON.stringify(noSourceInput),
    });
    assert.equal(noSourceResponse.status,200);
    const noSourceResult = await noSourceResponse.json();
    assert.deepEqual(noSourceResult,JSON.parse(cliNoSource.stdout));
    assert.equal(noSourceResult.onEligibility,'UNVERIFIED');
    assert.equal(noSourceResult.sourceProof[date2].status,'UNVERIFIED');
    assert.equal(noSourceResult.sourceProof[date2].reason,'MISSING_ARTIFACT_REFERENCE');
    assert.equal(noSourceResult.on.net,null);
    assert.equal(noSourceResult.difference,null);

    const beforeAmbiguousRead = await storageSnapshot(storage);
    const ambiguous = await fetch(url + '?scope=validation&stress=false');
    assert.equal(ambiguous.status,409);
    const ambiguousBody = await ambiguous.json();
    assert.equal(ambiguousBody.code,'RESULT_SELECTION_REQUIRED');
    assert.match(ambiguousBody.message,/여러 건/);
    assert.deepEqual(await storageSnapshot(storage),beforeAmbiguousRead);

    const invalid = {...input,artifacts:{[date2]:{packetId:'../escape',attestationId}}};
    const rejected = await fetch(url,{
      method:'POST',headers:{origin:new URL(url).origin,'content-type':'application/json'},
      body:JSON.stringify(invalid),
    });
    assert.equal(rejected.status,400);
  } finally {
    await new Promise(resolveClose => server.close(resolveClose));
  }
}));

async function withDashboard(callback) {
  const server = createLocalDashboardServer();
  await new Promise((resolveListen, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolveListen);
  });
  const endpoint = 'http://127.0.0.1:' + server.address().port + '/api/point-b-replay';
  try { return await callback(endpoint); }
  finally { await new Promise(resolveClose => server.close(resolveClose)); }
}

function missingDatasetPreview(datasetId) {
  return {
    contractVersion: POINT_B_BRIDGE_VERSION, ticker: '010060', datasetId,
    policyVersion: POINT_B_POLICY_V2, scope: 'validation', stress: false, artifacts: {},
  };
}

test('missing dataset preview does not initialize an empty local database', async () => withWorkspace(async ({storage}) => {
  const before = await storageSnapshot(storage);
  assert.deepEqual(before, []);
  await withDashboard(async endpoint => {
    const response = await fetch(endpoint, {
      method: 'POST', headers: {origin: new URL(endpoint).origin, 'content-type': 'application/json'},
      body: JSON.stringify(missingDatasetPreview('a'.repeat(64))),
    });
    assert.equal(response.status, 404);
    assert.deepEqual(await response.json(), {code: 'DATASET_NOT_FOUND'});
  });
  const after = await storageSnapshot(storage);
  assert.equal(after.length, 0, 'created files: ' + after.map(([file]) => file).join(', '));
  assert.deepEqual(await readdir(storage), []);
}));

test('corrupt local database fails closed without rewriting its file', async () => withWorkspace(async ({storage}) => {
  const directory = join(storage, '4_local_database');
  await mkdir(directory, {recursive: true});
  await writeFile(join(directory, 'prism.sqlite'), 'not a sqlite database\n');
  const before = await storageSnapshot(storage);
  await withDashboard(async endpoint => {
    const response = await fetch(endpoint, {
      method: 'POST', headers: {origin: new URL(endpoint).origin, 'content-type': 'application/json'},
      body: JSON.stringify(missingDatasetPreview('b'.repeat(64))),
    });
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), {code: 'BRIDGE_UNAVAILABLE'});
  });
  assert.deepEqual(changedStorageFiles(before, await storageSnapshot(storage)), []);
}));

test('failed preview leaves existing database rows and files unchanged', async () => withWorkspace(async ({storage}) => {
  const dataset = marketDataset();
  const datasetId = sha256(JSON.stringify(dataset));
  const initialized = await requestDatasets({on_conflict: 'id'}, {
    method: 'POST', body: JSON.stringify({id: datasetId, ticker: '010060', dataset}),
    prefer: 'resolution=ignore-duplicates',
  }, {root: storage});
  assert.equal(initialized.status, 201);
  const before = await storageSnapshot(storage);
  const missingId = 'f'.repeat(64);
  assert.notEqual(missingId, datasetId);
  await withDashboard(async endpoint => {
    const response = await fetch(endpoint, {
      method: 'POST', headers: {origin: new URL(endpoint).origin, 'content-type': 'application/json'},
      body: JSON.stringify(missingDatasetPreview(missingId)),
    });
    assert.equal(response.status, 404);
    assert.deepEqual(await response.json(), {code: 'DATASET_NOT_FOUND'});
  });
  const after = await storageSnapshot(storage);
  assert.deepEqual(changedStorageFiles(before, after), []);
  const datasets = await requestDatasets({id: 'eq.' + datasetId}, {}, {root: storage});
  assert.deepEqual(await datasets.json(), [{id: datasetId, ticker: '010060', dataset}]);
  const watchlist = await requestTable('prism_market_intelligence_watchlist', {}, {}, {root: storage});
  assert.equal((await watchlist.json()).length, 2);
}));


function observedPacket(date) {
  const at = value => date + 'T' + value + '+09:00';
  const snapshotCore = {
    contractVersion:'agentic-v1',snapshotId:'preopen:010060:' + date,ticker:'010060',
    tradeDate:date,source:'observed',origin:'direct_capture',
    asOf:at('08:00:00'),capturedAt:at('07:59:00'),availableAt:at('08:00:00'),
    evidence:[{id:'macro:fixture',kind:'official_macro',availableAt:at('07:58:00'),sha256:'c'.repeat(64)}],
  };
  const snapshot = {...snapshotCore,contentSha256:sha256(canonicalJson(snapshotCore))};
  const packetCore = {
    contractVersion:'agentic-v1',packetId:'packet:' + snapshot.snapshotId,ticker:'010060',
    tradeDate:date,sourceClass:'observed',snapshotId:snapshot.snapshotId,
    snapshotSha256:snapshot.contentSha256,asOf:snapshot.asOf,generatedAt:at('08:00:01'),
    evidenceIds:['macro:fixture'],
  };
  const packetRecord = {...packetCore,contentSha256:sha256(canonicalJson(packetCore))};
  const packet = syntheticPacket(date);
  packet.source = 'observed';
  packet.providerOrigin = 'direct_provider';
  packet.snapshot = snapshot;
  packet.packetRecord = packetRecord;
  packet.macro.captured_at = at('07:55:00');
  packet.macro.available_at = at('07:58:00');
  packet.macro.indicators[0].observedAt = at('07:55:00');
  packet.macro.indicators[0].availableAt = at('07:58:00');
  packet.company.collected_at = at('07:59:00');
  packet.a1.requestSha256 = 'e'.repeat(64);
  packet.a1.responseSha256 = sha256(packet.a1.text);
  packet.l4.requestSha256 = 'f'.repeat(64);
  packet.l4.responseSha256 = sha256(packet.l4.text);
  return {packet,snapshot,packetRecord};
}

for (const linked of [false, true]) test(linked
  ? 'linked Point B uses verified decision time for a delayed 08:20 publication'
  : 'unlinked historical S3 A1/L4 rows cannot supply observed lineage', async () => withWorkspace(async ({storage}) => {
  const dataset = marketDataset();
  const datasetId = sha256(JSON.stringify(dataset));
  const records = createPointBRecordStore({root:storage});
  const packetRecordId = 'packet:unlinked-20261208';
  const attestationId = 'proof:unlinked-20261208';
  const {packet,snapshot,packetRecord} = observedPacket(date2);
  const l4Version = 'L4-v3:' + 'd'.repeat(64);
  const a1Row = {
    ticker:'010060',target_date:date2,version:'A1-v2',mode:'observed',
    model:'gpt-6-luna',effort:'max',as_of:date2 + 'T08:35:00+09:00',
    completed_at:date2 + 'T08:40:00+09:00',
    opinion:{action:'ALLOW',market:'fixture',sector:'fixture',company:'fixture',
      rationale:'fixture',evidence_ids:['macro:fixture']},
    evidence:[{id:'macro:fixture',availableAt:date2 + 'T08:30:00+09:00',reconstructed:false}],
    request_sha256:'a'.repeat(64),response_sha256:'b'.repeat(64),
  };
  const l4Row = {
    ticker:'010060',target_date:date2,version:l4Version,mode:'observed',
    opinion:{action:'ALLOW'},request_sha256:'1'.repeat(64),response_sha256:'2'.repeat(64),
  };
  let requestedAt;
  if (linked) {
    const refs = {snapshotId:snapshot.snapshotId,packetId:packetRecord.packetId,
      packetSha256:packetRecord.contentSha256,as_of:a1Row.as_of};
    Object.assign(a1Row, refs);
    Object.assign(l4Row, refs);
  }
  const proof = {
    contractVersion:POINT_B_PROOF_VERSION,classification:'observed',policyVersion:POINT_B_POLICY_V2,
    tradeDate:date2,packetRecordId,datasetId,datasetSha256:datasetId,
    recordSha256:sha256(canonicalJson(packet)),snapshotId:snapshot.snapshotId,
    snapshotSha256:snapshot.contentSha256,packetId:packetRecord.packetId,
    packetSha256:packetRecord.contentSha256,
    a1:{version:'A1-v2',mode:'observed',rowSha256:sha256(canonicalJson(a1Row))},
    l4:{version:l4Version,mode:'observed',rowSha256:sha256(canonicalJson(l4Row))},
  };
  proof.attestationSha256 = sourceProofDigest(proof);
  await records.put('packet',packetRecordId,packet);
  await records.put('attestation',attestationId,proof);
  const store = async (_table, query) => query.version === 'eq.A1-v2' ? [a1Row]
    : query.version === 'eq.' + l4Version ? [l4Row] : [];
  const result = await runPointBReplayRequest({
    contractVersion:POINT_B_BRIDGE_VERSION,ticker:'010060',datasetId,
    policyVersion:POINT_B_POLICY_V2,scope:'validation',stress:false,
    artifacts:{[date2]:{packetId:packetRecordId,attestationId}},
  },{
    root:storage,store,recordStore:records,loadDataset:async()=>dataset,
    sourceReaders:{
      exportObservedPreopen:async(_store, {asOf}) => {
        requestedAt = asOf;
        return Date.parse(asOf) >= Date.parse(date2 + 'T08:20:00+09:00')
          ? {status:'ready',snapshot,packet:packetRecord} : {status:'unavailable'};
      },
    },
  });
  if (linked) {
    assert.equal(requestedAt, a1Row.as_of);
    assert.equal(result.sourceProof[date2].status, 'VERIFIED_OBSERVED');
    return;
  }
  assert.equal(hasSnapshotPacketLink(a1Row,{
    snapshotId:snapshot.snapshotId,packetId:packetRecord.packetId,packetSha256:packetRecord.contentSha256,
  }),false);
  assert.equal(hasSnapshotPacketLink(l4Row,{
    snapshotId:snapshot.snapshotId,packetId:packetRecord.packetId,packetSha256:packetRecord.contentSha256,
  }),false);
  assert.equal(result.sourceProof[date2].status,'UNVERIFIED');
  assert.equal(result.sourceProof[date2].reason,'S3_SNAPSHOT_LINK_MISSING');
  assert.equal(result.onEligibility,'UNVERIFIED');
  assert.equal(result.coverage.status,'UNVERIFIED');
  assert.equal(result.on.net,null);
  assert.equal(result.difference,null);
}));
