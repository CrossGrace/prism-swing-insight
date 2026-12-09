import {TICKERS} from '../../dashboard/swing/policy-lab/runtime/contracts.mjs';
import {POINT_A} from '../../dashboard/swing/policy-lab/runtime/point-a.mjs';
import {isAgentDay} from '../../dashboard/swing/policy-lab/runtime/agentic-decisions.mjs';
import {validAgentDecision} from '../../dashboard/swing/policy-lab/runtime/agentic-decisions.mjs';
import {kstDate} from '../../dashboard/swing/policy-lab/runtime/macro-context.mjs';
import {orderPlanPolicy} from '../../dashboard/swing/policy-lab/runtime/order-plans.mjs';
import {AgentDecisionError, readAgentDecisions} from '../../tools/agent_daily_decisions.mjs';
import {generateOrderPlan, orderPlanVersion, readOrderPlans} from '../../tools/agent_order_plans.mjs';
import {marketIntelligenceStore} from '../../tools/market_intelligence_store.mjs';

export const config = {background: true};
const reply = (body, status = 200) => Response.json(body, {status, headers: {'Cache-Control': 'private, no-store'}});

export default async function handler(request, context) {
  if (request.method !== 'POST') return reply({message: 'POST 요청만 지원합니다.'}, 405);
  if (!context?.user?.id) return reply({message: 'Netlify 팀 로그인이 필요합니다.'}, 401);
  const url = new URL(request.url);
  if (request.headers.get('origin') !== url.origin) return reply({message: '요청 출처를 확인하세요.'}, 403);
  const raw = await request.text();
  if (Buffer.byteLength(raw) > 32_768) return reply({message: '주문 계획 요청이 너무 큽니다.'}, 413);
  let input;
  try { input = JSON.parse(raw); } catch { return reply({message: '요청 형식을 확인하세요.'}, 400); }
  const {ticker, dates} = input ?? {};
  const today = kstDate(Date.now());
  if (ticker !== POINT_A.dataset.ticker || !TICKERS.has(ticker) || !Array.isArray(dates) || !dates.length
      || dates.length > 63 || dates.some(day => !isAgentDay(day) || day > today)
      || new Set(dates).size !== dates.length) {
    return reply({message: 'OCI홀딩스의 과거 거래일 1~63개를 확인하세요.'}, 400);
  }
  let policy;
  try { policy = orderPlanPolicy(input.policy); } catch (error) { return reply({message: error.message}, 400); }
  if (orderPlanVersion(policy) !== orderPlanVersion(POINT_A.policy)) {
    return reply({message: 'PointA 기준 정책과 일치하는 계획만 생성할 수 있습니다.'}, 400);
  }
  const supabaseUrl = Netlify.env.get('SUPABASE_URL');
  const secret = Netlify.env.get('SUPABASE_SECRET_KEY');
  if (!supabaseUrl || !secret) return reply({message: 'Supabase 연결이 설정되지 않았습니다.'}, 503);
  const start = [...dates].sort()[0], end = [...dates].sort().at(-1);
  const store = marketIntelligenceStore(supabaseUrl, secret);
  try {
    const [a1Rows, existing] = await Promise.all([
      readAgentDecisions(store, ticker, {start, end, mode: 'retrospective'}),
      readOrderPlans(store, ticker, orderPlanVersion(policy), {start, end, mode: 'retrospective'}),
    ]);
    const validA1 = new Set(a1Rows.filter(row => dates.includes(row.target_date)
      && validAgentDecision(row, ticker, 'retrospective')).map(row => row.target_date));
    const missingA1 = dates.filter(day => !validA1.has(day));
    if (missingA1.length) return reply({message: '먼저 각 거래일의 유효한 A1 장전 판단을 생성하세요.', missing: missingA1}, 422);
    const recorded = new Set(existing.map(row => row.target_date));
    const pending = dates.filter(day => !recorded.has(day));
    if (!pending.length) return reply({message: '생성할 PointA 일별 계획이 없습니다.'}, 409);
    const work = async () => {
      let next = 0;
      const worker = async () => {
        while (next < pending.length) {
          const day = pending[next++];
          try {
            await generateOrderPlan({store, key: Netlify.env.get('OPENAI_API_KEY'), ticker,
              date: day, mode: 'retrospective', policy});
          } catch (error) {
            const detail = error instanceof AgentDecisionError
              ? [error.status, error.diagnostic, error.message].filter(Boolean).join(' · ')
              : (error instanceof Error ? error.name + ': ' + error.message : 'internal');
            console.error('agent PointA plan failed', ticker, day, detail.slice(0, 240));
          }
        }
      };
      await Promise.all(Array.from({length: Math.min(3, pending.length)}, worker));
      console.log('agent PointA plan journal finished', ticker, {requested: pending.length});
    };
    await work();
    return reply({accepted: true, dates: pending.length, ticker, start, end}, 202);
  } catch {
    return reply({message: 'PointA 일별 계획 작업을 시작하지 못했습니다.'}, 502);
  }
}
