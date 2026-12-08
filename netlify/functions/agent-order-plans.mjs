import {TICKERS} from '../../dashboard/swing/policy-lab/runtime/contracts.mjs';
import {adjustedLadder, orderPlanPolicy} from '../../dashboard/swing/policy-lab/runtime/order-plans.mjs';
import {AgentDecisionError} from '../../tools/agent_daily_decisions.mjs';
import {generateOrderPlan} from '../../tools/agent_order_plans.mjs';
import {marketIntelligenceStore} from '../../tools/market_intelligence_store.mjs';

const reply = (body, status = 200) => Response.json(body, {status, headers: {'Cache-Control': 'private, no-store'}});

export default async function handler(request, context) {
  if (request.method !== 'POST') return reply({message: 'POST 요청만 지원합니다.'}, 405);
  if (!context?.user?.id) return reply({message: 'Netlify 팀 로그인이 필요합니다.'}, 401);
  if (request.headers.get('origin') !== new URL(request.url).origin) return reply({message: '요청 출처를 확인하세요.'}, 403);
  const url = Netlify.env.get('SUPABASE_URL');
  const key = Netlify.env.get('SUPABASE_SECRET_KEY');
  if (!url || !key) return reply({message: 'Supabase 연결이 설정되지 않았습니다.'}, 503);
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
    const row = await generateOrderPlan({ticker, date, mode, policy, store: marketIntelligenceStore(url, key),
      key: Netlify.env.get('OPENAI_API_KEY')});
    return reply({...row, adjustment: adjustedLadder(input.policy, row.opinion)});
  } catch (error) {
    return error instanceof AgentDecisionError ? reply({message: error.message}, error.status)
      : reply({message: '장전 주문 계획을 처리하지 못했습니다.'}, 502);
  }
}
