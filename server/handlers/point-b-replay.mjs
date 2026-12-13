import {
  createPointBRecordStore, getPointBReplayResult, PointBBridgeError,
  runPointBReplayRequest, isOpaqueId,
} from '../../tools/point_b_record_store.mjs';

const headers = {'Cache-Control':'private, no-store'};
const reply = (body, status = 200) => Response.json(body, {status, headers});
const fail = (code, status) => reply({code}, status);

export default async function handler(request, context = {}) {
  if (!['GET','POST'].includes(request.method)) return fail('METHOD_NOT_ALLOWED',405);
  const url = new URL(request.url);
  const root = context.root ?? process.env.PRISM_STORAGE_ROOT;
  let records;
  try {
    records = context.recordStore ?? createPointBRecordStore({root});
    if (request.method === 'GET') {
      if ([...url.searchParams.keys()].some(key => key !== 'resultId')
          || url.searchParams.getAll('resultId').length !== 1) return fail('INVALID_QUERY',400);
      const id = url.searchParams.get('resultId');
      if (!isOpaqueId(id)) return fail('INVALID_ID',400);
      const result = await getPointBReplayResult(records,id);
      return result ? reply(result) : fail('RESULT_NOT_FOUND',404);
    }
    if (request.headers.get('origin') !== url.origin
        || request.headers.get('content-type')?.split(';')[0] !== 'application/json') {
      return fail('INVALID_ORIGIN',403);
    }
    const raw = await request.text();
    if (Buffer.byteLength(raw) > 256_000) return fail('INVALID_REQUEST',413);
    let input;
    try { input = JSON.parse(raw); } catch { return fail('INVALID_JSON',400); }
    const result = await runPointBReplayRequest(input, {
      root, recordStore: records, store: context.store, loadDataset: context.loadDataset,
    });
    return reply(result);
  } catch (error) {
    if (error instanceof PointBBridgeError) return fail(error.code,error.status);
    return fail('BRIDGE_UNAVAILABLE',503);
  }
}
