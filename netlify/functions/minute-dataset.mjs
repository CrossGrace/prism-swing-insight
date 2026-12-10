import {MAX_DATASET_BYTES, TICKERS} from '../../dashboard/swing/policy-lab/replay.mjs';
import {minuteDatasetRanges, storedHistory} from '../../tools/minute_dataset_history.mjs';
import {requestDatasets} from '../../tools/supabase_minute_store.mjs';

const headers = {'Cache-Control': 'private, no-store'};
const fail = (message, status) => Response.json({message}, {status, headers});

export default async function handler(request, context) {
  if (request.method !== 'GET') {
    return Response.json({message: 'GET 요청만 지원합니다.'}, {status: 405, headers: {...headers, Allow: 'GET'}});
  }
  if (!context?.user?.id) return fail('Netlify 팀 로그인이 필요합니다.', 401);
  const query = new URL(request.url).searchParams;
  const ticker = query.get('ticker');
  const id = query.get('id');
  if (id !== null && !/^[0-9a-f]{64}$/.test(id)) return fail('분봉 데이터 번호를 확인하세요.', 400);
  if (!TICKERS.has(ticker)) return fail('종목코드를 확인하세요.', 400);
  const url = Netlify.env.get('SUPABASE_URL');
  const key = Netlify.env.get('SUPABASE_SECRET_KEY');
  if (!url || !key) return fail('Supabase 연결이 설정되지 않았습니다.', 503);
  try {
    const ranges = await minuteDatasetRanges(url, key, ticker);
    const selected = id ?? storedHistory(ranges)?.id;
    if (!selected) return fail('이 종목에 적재된 분봉 데이터가 없습니다.', 404);
    const [range] = ranges.filter(item => item.id === selected);
    if (query.get('status') === '1') {
      if (!range) return fail('이 종목에 적재된 분봉 데이터가 없습니다.', 404);
      return Response.json({datasetId: range.id, datasetUpdatedAt: range.created_at,
        start: range.start, end: range.end}, {headers});
    }
    const response = await requestDatasets(url, key, {
      ticker: 'eq.' + ticker, id: 'eq.' + selected, select: 'id,created_at,dataset', limit: 1,
    });
    const [entry] = await response.json();
    if (!entry) return fail('이 종목에 적재된 분봉 데이터가 없습니다.', 404);
    const body = JSON.stringify(entry.dataset);
    if (entry.dataset?.ticker !== ticker || Buffer.byteLength(body) > MAX_DATASET_BYTES) {
      throw new Error('Invalid stored dataset.');
    }
    return new Response(body, {
      headers: {...headers, 'Content-Type': 'application/json', 'X-Dataset-Id': entry.id,
        'X-Dataset-Updated-At': entry.created_at},
    });
  } catch {
    return fail('Supabase 분봉을 불러오지 못했습니다.', 502);
  }
}
