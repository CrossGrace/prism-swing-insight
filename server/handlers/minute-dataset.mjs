import {isAllowedRequestOrigin} from '../local-origin.mjs';
import {createHash} from 'node:crypto';
import {MAX_DATASET_BYTES, prepareReplay, TICKERS} from '../../dashboard/swing/policy-lab/replay.mjs';
import {requestDatasets} from '../../tools/prism_local_store.mjs';

const headers = {'Cache-Control': 'private, no-store'};
const fail = (message, status) => Response.json({message}, {status, headers});

export default async function handler(request, context) {
  if (!['GET', 'POST'].includes(request.method)) {
    return Response.json({message: 'GET, POST 요청을 지원합니다.'}, {status: 405, headers: {...headers, Allow: 'GET, POST'}});
  }
  const url = new URL(request.url);
  if (request.method === 'POST') {
    if (!isAllowedRequestOrigin(request.headers.get('origin'), url.origin, process.env.PRISM_LOCAL_PUBLIC_ORIGIN) || request.headers.get('content-type')?.split(';')[0] !== 'application/json') {
      return fail('요청 출처를 확인해 주세요.', 403);
    }
    const raw = await request.text();
    if (Buffer.byteLength(raw) > MAX_DATASET_BYTES) return fail('분봉 데이터는 최대 4 MB까지 저장할 수 있습니다.', 413);
    let dataset;
    try { dataset = JSON.parse(raw); prepareReplay(dataset); }
    catch { return fail('분봉 데이터 형식을 확인하세요.', 400); }
    if (!TICKERS.has(dataset?.ticker)) return fail('종목코드를 확인하세요.', 400);
    const id = createHash('sha256').update(JSON.stringify(dataset)).digest('hex');
    try {
      await requestDatasets({on_conflict: 'id'}, {method: 'POST', body: JSON.stringify({id, ticker: dataset.ticker, dataset}),
        prefer: 'resolution=ignore-duplicates'});
      return Response.json({id, ticker: dataset.ticker, sessions: dataset.sessions.length}, {status: 201, headers});
    } catch {
      return fail('로컬 분봉 데이터베이스에 저장하지 못했습니다.', 500);
    }
  }
  const query = new URL(request.url).searchParams;
  const ticker = query.get('ticker');
  const id = query.get('id');
  if (id !== null && !/^[0-9a-f]{64}$/.test(id)) return fail('분봉 데이터 번호를 확인하세요.', 400);
  if (!TICKERS.has(ticker)) return fail('종목코드를 확인하세요.', 400);
  try {
    const rows = await localDatasets({ticker: 'eq.' + ticker, select: 'id,dataset'});
    const selected = id ?? rows.map(row => ({...row,
      start: row.dataset?.sessions?.[0]?.[0], end: row.dataset?.sessions?.at(-1)?.[0]}))
      .filter(row => /^[0-9a-f]{64}$/.test(row.id) && /^\d{4}-\d{2}-\d{2}$/.test(row.start ?? '')
        && /^\d{4}-\d{2}-\d{2}$/.test(row.end ?? '') && row.start <= row.end)
      .sort((a, b) => b.end.localeCompare(a.end) || a.start.localeCompare(b.start))[0]?.id;
    if (!selected) return fail('이 종목에 적재된 분봉 데이터가 없습니다.', 404);
    const response = await requestDatasets({
      ticker: 'eq.' + ticker, id: 'eq.' + selected, select: 'id,dataset', limit: 1,
    });
    const [entry] = await response.json();
    if (!entry) return fail('이 종목에 적재된 분봉 데이터가 없습니다.', 404);
    const body = JSON.stringify(entry.dataset);
    if (entry.dataset?.ticker !== ticker || Buffer.byteLength(body) > MAX_DATASET_BYTES) {
      throw new Error('Invalid stored dataset.');
    }
    return new Response(body, {
      headers: {...headers, 'Content-Type': 'application/json', 'X-Dataset-Id': entry.id},
    });
  } catch {
    return fail('로컬 분봉 데이터베이스를 읽지 못했습니다.', 502);
  }
}

async function localDatasets(query) {
  const response = await requestDatasets(query);
  return response.json();
}
