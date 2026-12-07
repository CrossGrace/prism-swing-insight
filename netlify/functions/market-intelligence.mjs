import {COMPANIES} from '../../dashboard/swing/policy-lab/market-intelligence-config.mjs';
import {dashboardSigningKey, validDashboardSession} from '../shared/dashboard-session.mjs';
import {marketIntelligenceStore, REPORTS, WATCHLIST} from '../../tools/market_intelligence_store.mjs';

const headers = {'Cache-Control': 'private, no-store'};
const respond = (body, status = 200) => Response.json(body, {status, headers});
const fail = (message, status) => respond({message}, status);

function validDate(date) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const timestamp = Date.parse(date);
  return Number.isFinite(timestamp) && new Date(timestamp).toISOString().slice(0, 10) === date;
}

export default async function handler(request) {
  if (!['GET', 'PATCH'].includes(request.method)) {
    return Response.json({message: '허용되지 않는 요청입니다.'}, {status: 405, headers: {...headers, Allow: 'GET, PATCH'}});
  }
  const settings = Netlify.env.get('PRISM_DASHBOARD_ACCESS');
  if (!settings) return fail('대시보드 접속 설정을 확인해 주세요.', 503);
  try {
    const {sessionKey} = JSON.parse(settings);
    if (!sessionKey) return fail('대시보드 접속 설정을 확인해 주세요.', 503);
    if (!await validDashboardSession(request, await dashboardSigningKey(sessionKey))) {
      return fail('대시보드에 다시 로그인해 주세요.', 401);
    }
  } catch {
    return fail('대시보드 접속 설정을 확인해 주세요.', 503);
  }
  const url = new URL(request.url);
  const ticker = url.searchParams.get('ticker');
  const date = url.searchParams.get('date');
  if (!Object.hasOwn(COMPANIES, ticker)) return fail('종목코드를 확인해 주세요.', 400);
  if (date !== null && !validDate(date)) return fail('조회 날짜를 확인해 주세요.', 400);
  const supabaseUrl = Netlify.env.get('SUPABASE_URL');
  const key = Netlify.env.get('SUPABASE_SECRET_KEY');
  if (!supabaseUrl || !key) return fail('Supabase 연결이 설정되지 않았습니다.', 503);
  const store = marketIntelligenceStore(supabaseUrl, key);
  const filter = {ticker: 'eq.' + ticker};
  try {
    if (request.method === 'PATCH') {
      if (request.headers.get('origin') !== url.origin
          || request.headers.get('content-type')?.split(';')[0] !== 'application/json') {
        return fail('요청 출처를 확인해 주세요.', 403);
      }
      const value = await request.text();
      if (value.length > 128) return fail('수집 설정을 확인해 주세요.', 400);
      const body = JSON.parse(value);
      if (typeof body?.enabled !== 'boolean') return fail('수집 설정을 확인해 주세요.', 400);
      const [subscription] = await store(WATCHLIST, {...filter, select: 'enabled'}, {
        method: 'PATCH', body: JSON.stringify({enabled: body.enabled}), prefer: 'return=representation',
      });
      return subscription ? respond(subscription) : fail('지원 종목 설정을 찾지 못했습니다.', 404);
    }
    const [reports, [subscription], recent] = await Promise.all([
      store(REPORTS, {...filter, select: 'report_date,collected_at,phase,provider,sections',
        ...(date ? {report_date: 'eq.' + date} : {}), order: 'report_date.desc', limit: 1}),
      store(WATCHLIST, {...filter, select: 'enabled'}),
      store(REPORTS, {...filter, select: 'report_date', order: 'report_date.desc', limit: 30}),
    ]);
    return respond({report: reports[0] ?? null, enabled: subscription?.enabled ?? null,
      recentDates: recent.map(row => row.report_date)});
  } catch (error) {
    if (error instanceof SyntaxError && request.method === 'PATCH') return fail('수집 설정을 확인해 주세요.', 400);
    return fail('Supabase에서 시황을 처리하지 못했습니다.', 502);
  }
}
