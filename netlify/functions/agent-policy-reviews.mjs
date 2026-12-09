import {TICKERS} from '../../dashboard/swing/policy-lab/runtime/contracts.mjs';
import {isAgentDay} from '../../dashboard/swing/policy-lab/runtime/agentic-decisions.mjs';
import {AgentDecisionError} from '../../tools/agent_daily_decisions.mjs';
import {generatePointAPolicyReview, readPointAPolicyReviews} from '../../tools/agent_policy_reviews.mjs';
import {marketIntelligenceStore} from '../../tools/market_intelligence_store.mjs';

const reply = (body, status = 200) => Response.json(body, {status, headers: {'Cache-Control': 'private, no-store'}});

export default async function handler(request, context) {
  if (!['GET', 'POST'].includes(request.method)) return reply({message: 'GET, POST 요청을 지원합니다.'}, 405);
  if (!context?.user?.id) return reply({message: 'Netlify 팀 로그인이 필요합니다.'}, 401);
  const url = new URL(request.url);
  const ticker = url.searchParams.get('ticker');
  const date = url.searchParams.get('date');
  if (!TICKERS.has(ticker) || (date !== null && !isAgentDay(date))) {
    return reply({message: '종목과 날짜를 확인하세요.'}, 400);
  }
  const supabaseUrl = Netlify.env.get('SUPABASE_URL');
  const secret = Netlify.env.get('SUPABASE_SECRET_KEY');
  if (!supabaseUrl || !secret) return reply({message: 'Supabase 연결이 설정되지 않았습니다.'}, 503);
  const store = marketIntelligenceStore(supabaseUrl, secret);
  try {
    if (request.method === 'GET') return reply(await readPointAPolicyReviews(store, ticker, {date: date ?? undefined, limit: 1}));
    if (request.headers.get('origin') !== url.origin) return reply({message: '요청 출처를 확인하세요.'}, 403);
    const body = await request.text();
    if (Buffer.byteLength(body) > 4096) return reply({message: '검토 요청이 너무 큽니다.'}, 413);
    const input = body ? JSON.parse(body) : {};
    if (input.ticker !== ticker) return reply({message: '요청 종목을 확인하세요.'}, 400);
    const row = await generatePointAPolicyReview({store, key: Netlify.env.get('OPENAI_API_KEY'), ticker});
    return reply(row);
  } catch (error) {
    if (error instanceof AgentDecisionError) return reply({message: error.message}, error.status);
    return reply({message: 'PointA 정책 검토를 처리하지 못했습니다.'}, 502);
  }
}
