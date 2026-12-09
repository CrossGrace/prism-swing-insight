import {COMPANIES} from '../../dashboard/swing/policy-lab/market-intelligence-config.mjs';
import {AGENT_MODES, AGENT_VERSION, AGENT_VERSIONS, isAgentDay} from '../../dashboard/swing/policy-lab/runtime/agentic-decisions.mjs';
import {marketIntelligenceStore} from '../../tools/market_intelligence_store.mjs';
import {AgentDecisionError, generateAgentDecision, readAgentDecisions} from '../../tools/agent_daily_decisions.mjs';
import {dashboardSigningKey, validDashboardSession} from '../shared/dashboard-session.mjs';

const reply = (body, status = 200) => Response.json(body, {status, headers: {'Cache-Control': 'private, no-store'}});

export default async function handler(request) {
  if (!['GET', 'POST'].includes(request.method)) return reply({message: 'GET, POST 요청을 지원합니다.'}, 405);
  const url = new URL(request.url);
  const ticker = url.searchParams.get('ticker');
  const date = url.searchParams.get('date');
  const start = url.searchParams.get('start') ?? date;
  const end = url.searchParams.get('end') ?? (date ?? start);
  const mode = url.searchParams.get('mode');
  const version = url.searchParams.get('version');
  const versions = url.searchParams.get('versions');
  try {
    const settings = JSON.parse(Netlify.env.get('PRISM_DASHBOARD_ACCESS') ?? '{}');
    if (!settings.sessionKey) return reply({message: '대시보드 접속 설정을 확인해 주세요.'}, 503);
    if (!await validDashboardSession(request, await dashboardSigningKey(settings.sessionKey))) {
      return reply({message: '대시보드에 다시 로그인해 주세요.'}, 401);
    }
    if (!Object.hasOwn(COMPANIES, ticker) || (date !== null && !isAgentDay(date))
        || (start !== null && !isAgentDay(start)) || (end !== null && !isAgentDay(end))
        || (start && end && start > end) || (date && (url.searchParams.has('start') || url.searchParams.has('end')))
        || (mode !== null && !AGENT_MODES.includes(mode))
        || (version !== null && !AGENT_VERSIONS.includes(version))
        || (versions !== null && versions !== 'all') || (version !== null && versions !== null)) {
      return reply({message: '종목과 날짜, 판단 버전을 확인하세요.'}, 400);
    }
    const supabaseUrl = Netlify.env.get('SUPABASE_URL');
    const secret = Netlify.env.get('SUPABASE_SECRET_KEY');
    if (!supabaseUrl || !secret) return reply({message: 'Supabase 연결이 설정되지 않았습니다.'}, 503);
    const store = marketIntelligenceStore(supabaseUrl, secret);
    if (request.method === 'POST') {
      if (request.headers.get('origin') !== url.origin) return reply({message: '요청 출처를 확인하세요.'}, 403);
      const row = await generateAgentDecision({store, key: Netlify.env.get('OPENAI_API_KEY'), ticker, date, mode});
      return reply(row);
    }
    const rows = await readAgentDecisions(store, ticker, {start, end, mode,
      version: version ?? AGENT_VERSION, versions: versions ?? 'current'});
    return reply(date ? rows : rows.map(({evidence, usage, ...row}) => row));
  } catch (error) {
    if (error instanceof AgentDecisionError) {
      if (error.diagnostic) console.error('agent decision failed', ticker, date, error.diagnostic);
      const detail = error.diagnostic ? ' (' + error.diagnostic + ')' : '';
      return reply({message: error.message + detail}, error.status);
    }
    return reply({message: 'A1 판단 기록을 처리하지 못했습니다.'}, 502);
  }
}
