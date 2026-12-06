import {LADDER_FIELDS} from '../../dashboard/swing/policy-lab/capital-ladder.mjs';
import {FIELDS, MAX_DATASET_BYTES, TICKERS, prepareReplay, replay, validatePolicy} from '../../dashboard/swing/policy-lab/replay.mjs';
import {MAX_MACRO_BYTES} from '../../dashboard/swing/policy-lab/runtime/macro-overlay.mjs';
import {importSimulationRuns} from '../../tools/import_simulation_runs.mjs';
import {requestDatasets, requestTable} from '../../tools/supabase_minute_store.mjs';

const table = 'prism_simulation_runs';
const headers = {'Cache-Control': 'private, no-store'};
const json = (value, status = 200) => Response.json(value, {status, headers});
const problem = (message, status) => json({message}, status);
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const day = /^\d{4}-\d{2}-\d{2}$/;
const instant = /^\d{4}-\d{2}-\d{2}T[\d:.]+(?:Z|\+00:00)$/;
const listSize = 15;
const summaryFields = 'id,created_at,summary,favorite_at';

const chartSeries = sessions => sessions.map(({date, bars}) => [date,
  bars.map(({time, open, high, low, close, volume, vwap, ema20}) =>
    [time, open, high, low, close, volume, vwap, ema20])]);

async function loadRecordedChart(run, url, key) {
  if (!run.result.historySource || !run.result.datasetId || run.result.series?.length) return;
  const response = await requestDatasets(url, key, {
    ticker: 'eq.' + run.summary.ticker, id: 'eq.' + run.result.datasetId, select: 'dataset', limit: 1,
  });
  const [entry] = await response.json();
  if (!entry) return;
  const data = prepareReplay(entry.dataset);
  run.result.series = chartSeries([...data.search, ...data.validation].filter(session =>
    session.date >= run.summary.start && session.date <= run.summary.end));
}

function createRun(source, input) {
  const fields = ['id', 'name', 'entryMode', 'strategies', ...LADDER_FIELDS, ...FIELDS.map(([field]) => field)];
  const policy = validatePolicy(Object.fromEntries(fields
    .filter(field => Object.hasOwn(input.policy ?? {}, field))
    .map(field => [field, input.policy[field]])));
  if (typeof policy.id !== 'string' || !policy.id || policy.id.length > 64) {
    throw new Error('정책을 다시 선택하세요.');
  }
  const data = prepareReplay(source);
  const available = input.scope === 'search' ? data.search : input.scope === 'validation'
    ? data.validation : [...data.search, ...data.validation];
  const startIndex = available.findIndex(session => session.date === input.start);
  const endIndex = available.findIndex(session => session.date === input.end);
  if (startIndex < 0 || endIndex < startIndex) throw new Error('선택한 기간에 해당하는 거래일을 확인하세요.');
  const sessions = available.slice(startIndex, endIndex + 1);
  const {macroDecisions} = input;
  if (macroDecisions !== undefined && (source.ticker !== '010060'
      || Buffer.byteLength(JSON.stringify(macroDecisions)) > MAX_MACRO_BYTES)) {
    throw new Error('OCI홀딩스 매크로 의견은 최대 64 KB까지 사용할 수 있습니다.');
  }
  const {trades, events, orders, ...metrics} = replay(sessions, policy, input.initialCapital, undefined, {macroDecisions});
  return {
    summary: {ticker: source.ticker, name: policy.name, start: input.start, end: input.end,
      scope: input.scope, count: trades.length, net: metrics.liquidatedNet},
    result: {version: 2, policy, datasetId: input.datasetId ?? null, metrics, trades, events,
      series: chartSeries(sessions), ...(orders ? {orders, macroDecisions: macroDecisions ?? []} : {})},
  };
}

export default async function handler(request, context) {
  if (!['GET', 'POST', 'PATCH'].includes(request.method)) {
    return Response.json({message: 'GET, POST, PATCH 요청을 지원합니다.'}, {status: 405, headers: {...headers, Allow: 'GET, POST, PATCH'}});
  }
  const user = context?.user?.id;
  if (!user) return problem('Netlify 팀 로그인이 필요합니다.', 401);
  const url = Netlify.env.get('SUPABASE_URL');
  const key = Netlify.env.get('SUPABASE_SECRET_KEY');
  if (!url || !key) return problem('Supabase 연결이 설정되지 않았습니다.', 503);
  const query = new URL(request.url).searchParams;
  const owner = 'eq.' + user;

  try {
    if (request.method === 'PATCH') {
      const id = query.get('id');
      if (!uuid.test(id ?? '')) return problem('실행 기록 번호를 확인하세요.', 400);
      const raw = await request.text();
      if (Buffer.byteLength(raw) > 128) return problem('즐겨찾기 요청 형식을 확인하세요.', 400);
      let input;
      try {
        input = JSON.parse(raw);
      } catch {
        return problem('즐겨찾기 요청 형식을 확인하세요.', 400);
      }
      if (typeof input?.favorite !== 'boolean') return problem('즐겨찾기 상태를 확인하세요.', 400);

      const response = await requestTable(url, key, table, {
        owner_id: owner, id: 'eq.' + id, select: summaryFields,
      }, {
        method: 'PATCH', body: JSON.stringify({favorite_at: input.favorite ? new Date().toISOString() : null}),
        prefer: 'return=representation',
      });
      const [run] = await response.json();
      return run ? json(run) : problem('시뮬레이션 기록을 찾을 수 없습니다.', 404);
    }

    if (request.method === 'GET') {
      const id = query.get('id');
      if (id !== null) {
        if (!uuid.test(id)) return problem('실행 기록 번호를 확인하세요.', 400);
        const response = await requestTable(url, key, table,
          {owner_id: owner, id: 'eq.' + id, select: 'id,created_at,summary,result'});
        const [run] = await response.json();
        if (!run) return problem('시뮬레이션 기록을 찾을 수 없습니다.', 404);
        try {
          await loadRecordedChart(run, url, key);
        } catch {
          // An unavailable price snapshot must not hide the saved execution ledger.
        }
        return json(run);
      }
      const cursor = query.get('before');
      const [before, beforeId, extra] = (cursor ?? '').split('|');
      if (cursor !== null && (!instant.test(before) || !uuid.test(beforeId ?? '') || extra !== undefined)) {
        return problem('기록 조회 기준을 확인하세요.', 400);
      }
      const response = await requestTable(url, key, table, {
        owner_id: owner, select: summaryFields, order: 'created_at.desc,id.desc', limit: listSize + 1,
        ...(query.get('favorites') === '1' ? {favorite_at: 'not.is.null'} : {}),
        ...(cursor ? {or: '(created_at.lt.' + before + ',and(created_at.eq.' + before + ',id.lt.' + beforeId + '))'} : {}),
      });
      const rows = await response.json();
      const items = rows.slice(0, listSize);
      const last = items.at(-1);
      return json({items, next: rows.length > listSize ? last.created_at + '|' + last.id : null});
    }

    const raw = await request.text();
    if (Buffer.byteLength(raw) > MAX_DATASET_BYTES + MAX_MACRO_BYTES + 8192) return problem('최대 4 MB의 분봉 데이터를 사용할 수 있습니다.', 413);
    let input;
    try {
      input = JSON.parse(raw);
    } catch {
      return problem('시뮬레이션 요청 형식을 확인하세요.', 400);
    }
    if (query.get('import') === '1') {
      let runs;
      try {
        runs = importSimulationRuns(input, user);
      } catch (error) {
        return problem(error instanceof SyntaxError ? 'JSON 파일의 형식을 확인하세요.' : error.message, 400);
      }
      const body = JSON.stringify(runs);
      if (Buffer.byteLength(body) > MAX_DATASET_BYTES) return problem('저장할 결과가 너무 큽니다.', 413);
      const response = await requestTable(url, key, table, {on_conflict: 'id', select: 'id'}, {
        method: 'POST', body, prefer: 'resolution=ignore-duplicates,return=representation',
      });
      const inserted = (await response.json()).length;
      return json({id: runs[0].id, count: runs.length, inserted}, inserted ? 201 : 200);
    }

    if (!uuid.test(input?.id ?? '') || !TICKERS.has(input.ticker)
        || !['all', 'search', 'validation'].includes(input.scope)
        || !day.test(input.start) || !day.test(input.end)
        || (input.datasetId != null && !/^[0-9a-f]{64}$/.test(input.datasetId))
        || !Number.isSafeInteger(input.initialCapital) || input.initialCapital <= 0) {
      return problem('종목, 정책, 시뮬레이션 기간을 확인하세요.', 400);
    }

    let source = input.dataset;
    if (input.datasetId) {
      const response = await requestDatasets(url, key, {
        ticker: 'eq.' + input.ticker, id: 'eq.' + input.datasetId, select: 'dataset', limit: 1,
      });
      const [entry] = await response.json();
      source = entry?.dataset;
    }
    if (source?.ticker !== input.ticker) return problem('선택한 종목의 분봉 데이터를 찾을 수 없습니다.', 400);
    let run;
    try {
      run = createRun(source, input);
    } catch (error) {
      return problem(error.message, 400);
    }
    const response = await requestTable(url, key, table, {on_conflict: 'id', select: 'id,created_at,summary'}, {
      method: 'POST', body: JSON.stringify({id: input.id, owner_id: user, ...run}),
      prefer: 'resolution=ignore-duplicates,return=representation',
    });
    const [saved] = await response.json();
    if (saved) return json(saved, 201);

    const existing = await requestTable(url, key, table, {
      id: 'eq.' + input.id, owner_id: owner, select: 'id,created_at,summary',
    });
    const [sameRun] = await existing.json();
    return sameRun ? json(sameRun) : problem('새 실행 번호로 다시 시도하세요.', 409);
  } catch {
    return problem('Supabase에서 시뮬레이션 기록을 처리하지 못했습니다.', 502);
  }
}
