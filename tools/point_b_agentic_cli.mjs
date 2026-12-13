import {pathToFileURL} from 'node:url';
import {
  createPointBRecordStore, isOpaqueId, PointBBridgeError, runPointBReplayRequest,
} from './point_b_record_store.mjs';

function usage() { throw new PointBBridgeError('USAGE',400); }
function parseInput(args) {
  if (args.length !== 2 || args[0] !== '--input-file' || !args[1]) usage();
  return args[1];
}
function parseImport(args) {
  if (args.length !== 4 || args[0] !== '--id' || args[2] !== '--input-file' || !args[1] || !args[3]) usage();
  if (!isOpaqueId(args[1])) throw new PointBBridgeError('INVALID_ID',400);
  return {id:args[1], file:args[3]};
}
function parseReplay(args) {
  if (!['--input-file','--result-id'].includes(args[0]) || !args[1]) usage();
  const result = {file:args[1], resultId:undefined};
  if (args.length === 2) return result;
  if (args.length !== 4 || args[2] !== '--result-id' || !isOpaqueId(args[3])) usage();
  result.resultId = args[3];
  return result;
}

export async function main(args = process.argv.slice(2), options = {}) {
  const root = options.root ?? process.env.PRISM_STORAGE_ROOT;
  const records = options.recordStore ?? createPointBRecordStore({root});
  const [command, ...rest] = args;
  if (command === 'import-packet' || command === 'import-attestation') {
    const {id, file} = parseImport(rest);
    const payload = await records.readInputFile(file);
    const kind = command === 'import-packet' ? 'packet' : 'attestation';
    const stored = await records.put(kind,id,payload);
    return {kind, id, created:stored.created};
  }
  if (command === 'replay') {
    const {file, resultId} = parseReplay(rest);
    let input = await records.readInputFile(file);
    if (resultId) {
      if (input?.resultId !== undefined && input.resultId !== resultId) {
        throw new PointBBridgeError('IDEMPOTENCY_CONFLICT',409);
      }
      input = {...input, resultId};
    }
    return runPointBReplayRequest(input,{...options,root,recordStore:records});
  }
  usage();
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    console.log(JSON.stringify(await main(),null,2));
  } catch (error) {
    console.error(error instanceof PointBBridgeError ? error.code : 'BRIDGE_FAILED');
    process.exitCode = 1;
  }
}
