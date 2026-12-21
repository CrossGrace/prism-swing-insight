import {isAllowedRequestOrigin} from '../local-origin.mjs';
import {
  createPointBRecordStore, getPointBReplayResult, PointBBridgeError,
  runPointBReplayRequest, isOpaqueId, readPaperDay,
} from '../../tools/point_b_record_store.mjs';

const headers = {'Cache-Control':'private, no-store'};
const reply = (body, status = 200) => Response.json(body, {status, headers});
const fail = (code, status, message = null) => reply(message ? {code, message} : {code}, status);

export default async function handler(request, context = {}) {
  if (!['GET','POST'].includes(request.method)) return fail('METHOD_NOT_ALLOWED',405);
  const url = new URL(request.url);
  const root = context.root ?? process.env.PRISM_STORAGE_ROOT;
  let records;
  try {
    records = context.recordStore ?? createPointBRecordStore({root});
    if (request.method === 'GET') {
      const keys = [...url.searchParams.keys()];
      if (keys.length === 2 && keys.includes('paperDate') && keys.includes('datasetId')) {
        const paper = await readPaperDay(root, url.searchParams.get('paperDate'), url.searchParams.get('datasetId'));
        return paper ? reply(paper) : fail('PAPER_UNVERIFIED',404);
      }
      if (keys.length === 1 && keys[0] === 'resultId' && url.searchParams.getAll('resultId').length === 1) {
        const id = url.searchParams.get('resultId');
        if (!isOpaqueId(id)) return fail('INVALID_ID',400);
        const result = await getPointBReplayResult(records,id);
        return result ? reply(result) : fail('RESULT_NOT_FOUND',404);
      }
      if (keys.length !== 2 || keys.some(key => !['scope','stress'].includes(key))
          || url.searchParams.getAll('scope').length !== 1 || url.searchParams.getAll('stress').length !== 1) {
        return fail('INVALID_QUERY',400);
      }
      const scope = url.searchParams.get('scope');
      const stressValue = url.searchParams.get('stress');
      if (!['all','validation'].includes(scope) || !['true','false'].includes(stressValue)) {
        return fail('INVALID_QUERY',400);
      }
      const stress = stressValue === 'true';
      const matches = (await records.list('result')).filter(envelope => {
        const result = envelope.payload;
        return result?.contractVersion === 'point-b-replay-result-v1'
          && result.resultId === envelope.id && result.ticker === '010060'
          && result.policyVersion === 'point-b-research-v2'
          && /^[a-f0-9]{64}$/.test(result.datasetId ?? '')
          && result.scope === scope && result.stress === stress;
      });
      if (matches.length > 1) return fail('RESULT_SELECTION_REQUIRED',409,
        '선택 조건과 일치하는 저장 결과가 여러 건입니다. resultId를 지정해야 합니다.');
      if (!matches.length) return fail('RESULT_NOT_FOUND',404);
      return reply(matches[0].payload);
    }
    if (!isAllowedRequestOrigin(request.headers.get('origin'), url.origin, process.env.PRISM_LOCAL_PUBLIC_ORIGIN)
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
