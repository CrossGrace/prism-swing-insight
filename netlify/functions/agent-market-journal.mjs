import {TICKERS} from '../../dashboard/swing/policy-lab/runtime/contracts.mjs';
import {AGENT_MODES, AGENT_VERSION, isAgentDay} from '../../dashboard/swing/policy-lab/runtime/agentic-decisions.mjs';
import {kstDate} from '../../dashboard/swing/policy-lab/runtime/macro-context.mjs';
import {AgentDecisionError, generateAgentDecision, readAgentDecisions} from '../../tools/agent_daily_decisions.mjs';
import {ARCHIVE, marketIntelligenceStore} from '../../tools/market_intelligence_store.mjs';

export const config = {background: true};
const reply = (body, status = 200) => Response.json(body, {status, headers: {'Cache-Control': 'private, no-store'}});

export default async function handler(request, context) {
  if (request.method !== 'POST') return reply({message: 'POST 요청만 지원합니다.'}, 405);
  if (!context?.user?.id) return reply({message: 'Netlify 팀 로그인이 필요합니다.'}, 401);
  const url = new URL(request.url);
  if (request.headers.get('origin') !== url.origin) return reply({message: '요청 출처를 확인하세요.'}, 403);
  const body = await request.text();
  if (Buffer.byteLength(body) > 4096) return reply({message: '분석 기간 요청이 너무 큽니다.'}, 413);
  let input;
  try { input = JSON.parse(body); } catch { return reply({message: '요청 형식을 확인하세요.'}, 400); }
  const {ticker, start, end} = input ?? {};
  const today = kstDate(Date.now());
  if (!TICKERS.has(ticker) || !isAgentDay(start) || !isAgentDay(end) || start > end || end > today
      || Date.parse(end) - Date.parse(start) > 62 * 86400000) {
    return reply({message: '종목 또는 분석 기간을 확인하세요. 한 번에 최대 63일을 분석할 수 있습니다.'}, 400);
  }
  const supabaseUrl = Netlify.env.get('SUPABASE_URL');
  const secret = Netlify.env.get('SUPABASE_SECRET_KEY');
  if (!supabaseUrl || !secret) return reply({message: 'Supabase 연결이 설정되지 않았습니다.'}, 503);
  const store = marketIntelligenceStore(supabaseUrl, secret);
  try {
    const dates = await store(ARCHIVE, {ticker: 'eq.' + ticker,
      and: '(report_date.gte.' + start + ',report_date.lte.' + end + ')',
      select: 'report_date', order: 'report_date.asc', limit: 120});
    const sessions = [...new Set(dates.map(row => row.report_date)
      .filter(day => isAgentDay(day) && day >= start && day <= end && day < today))];
    if (!sessions.length) return reply({message: '선택 종목의 기간 내 일별 시장 원장이 없습니다.'}, 422);
    const existing = await readAgentDecisions(store, ticker, {start, end, mode: 'retrospective', version: AGENT_VERSION});
    const recorded = new Set((existing ?? []).filter(row => row.mode === AGENT_MODES[1] && row.version === AGENT_VERSION)
      .map(row => row.target_date));
    const pending = sessions.filter(day => !recorded.has(day));
    if (!pending.length) return reply({message: '생성할 누락 기록이 없습니다.'}, 409);
    const key = Netlify.env.get('OPENAI_API_KEY');
    const run = async () => {
      let next = 0;
      const worker = async () => {
        while (next < pending.length) {
          const day = pending[next++];
          try {
            await generateAgentDecision({store, key, ticker, date: day, mode: 'retrospective'});
          } catch (error) {
            console.error('agent market journal failed', ticker, day,
              error instanceof AgentDecisionError ? (error.diagnostic ?? 'status_' + error.status) : 'internal');
          }
        }
      };
      await Promise.all(Array.from({length: Math.min(3, pending.length)}, worker));
      console.log('agent market journal finished', ticker, {requested: pending.length});
    };
    await run();
    return reply({accepted: true, dates: pending.length, ticker, start, end}, 202);
  } catch {
    return reply({message: '일별 시황 기록 작업을 시작하지 못했습니다.'}, 502);
  }
}
