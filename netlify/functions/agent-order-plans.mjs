import {TICKERS} from '../../dashboard/swing/policy-lab/runtime/contracts.mjs';
import {adjustedLadder, orderPlanPolicy} from '../../dashboard/swing/policy-lab/runtime/order-plans.mjs';
import {POINT_A} from '../../dashboard/swing/policy-lab/runtime/point-a.mjs';
import {isAgentDay} from '../../dashboard/swing/policy-lab/runtime/agentic-decisions.mjs';
import {kstDate} from '../../dashboard/swing/policy-lab/runtime/macro-context.mjs';
import {AgentDecisionError} from '../../tools/agent_daily_decisions.mjs';
import {generateOrderPlan, orderPlanVersion, readOrderPlans} from '../../tools/agent_order_plans.mjs';
import {marketIntelligenceStore} from '../../tools/market_intelligence_store.mjs';

const reply = (body, status = 200) => Response.json(body, {status, headers: {'Cache-Control': 'private, no-store'}});

export default async function handler(request, context) {
  if (!['GET', 'POST'].includes(request.method)) return reply({message: 'GET과 POST 요청을 지원합니다.'}, 405);
  if (!context?.user?.id) return reply({message: 'Netlify 팀 로그인이 필요합니다.'}, 401);
  const requestUrl = new URL(request.url);
  if (request.method === 'POST' && request.headers.get('origin') !== requestUrl.origin) return reply({message: '요청 출처를 확인하세요.'}, 403);
  const url = Netlify.env.get('SUPABASE_URL');
  const key = Netlify.env.get('SUPABASE_SECRET_KEY');
  if (!url || !key) return reply({message: 'Supabase 연결이 설정되지 않았습니다.'}, 503);
  const store = marketIntelligenceStore(url, key);
  if (request.method === 'GET') {
    const params = requestUrl.searchParams;
    const ticker = params.get('ticker'), start = params.get('start'), end = params.get('end'), mode = params.get('mode') ?? 'retrospective';
    if (ticker !== POINT_A.dataset.ticker || !TICKERS.has(ticker) || !isAgentDay(start) || !isAgentDay(end)
        || start > end || end > kstDate(Date.now()) || Date.parse(end) - Date.parse(start) > 370 * 86400000
        || !['observed', 'retrospective'].includes(mode)) return reply({message: 'PointA 주문 계획 조회 구간을 확인하세요.'}, 400);
    try {
      const rows = await readOrderPlans(store, ticker, orderPlanVersion(POINT_A.policy), {start, end, mode});
      if (params.get('detail') === '1') return reply(rows);
      return reply(rows.map(({target_date, opinion, completed_at}) => ({target_date,
        action: opinion?.action, completed_at})));
    } catch {
      return reply({message: 'PointA 주문 계획 기록을 불러오지 못했습니다.'}, 502);
    }
  }
  let input;
  try {
    const body = await request.text();
    if (Buffer.byteLength(body) > 8192) return reply({message: '주문 계획 요청이 너무 큽니다.'}, 413);
    input = JSON.parse(body);
    if (!TICKERS.has(input?.ticker)) throw new Error('종목을 확인하세요.');
    input.policy = orderPlanPolicy(input.policy);
  } catch (error) {
    return reply({message: error instanceof SyntaxError ? '주문 계획 요청 형식을 확인하세요.' : error.message}, 400);
  }
  try {
    const {ticker, date, mode, policy} = input;
    const row = await generateOrderPlan({ticker, date, mode, policy, store,
      key: Netlify.env.get('OPENAI_API_KEY')});
    return reply({...row, adjustment: adjustedLadder(input.policy, row.opinion)});
  } catch (error) {
    return error instanceof AgentDecisionError ? reply({message: error.message}, error.status)
      : reply({message: '장전 주문 계획을 처리하지 못했습니다.'}, 502);
  }
}
