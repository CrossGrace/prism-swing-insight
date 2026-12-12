import {readFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {POINT_A} from '../dashboard/swing/policy-lab/runtime/point-a.mjs';
import {generateAgentDecision} from './agent_daily_decisions.mjs';
import {generateOrderPlan} from './agent_order_plans.mjs';
import {marketIntelligenceStore} from './market_intelligence_store.mjs';

export async function recordPointAObserved(session, {
  store, key, clock = Date.now,
} = {}) {
  const date = session?.date;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date ?? '')) throw new Error('KRX 세션 날짜를 확인하세요.');
  const ticker = POINT_A.dataset.ticker;
  const decision = await generateAgentDecision({store, key, ticker, date, mode: 'observed', clock});
  const plan = await generateOrderPlan({store, key, ticker, date, mode: 'observed', policy: POINT_A.policy, clock});
  return {decision, plan};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [file] = process.argv.slice(2);
    if (!file || process.argv.length !== 3) throw new Error('Usage: node tools/agent_pointa_observed.mjs <sessions.json>');
    const sessions = JSON.parse(await readFile(file, 'utf8'));
    if (!Array.isArray(sessions)) throw new Error('KRX 세션 목록 형식을 확인하세요.');
    if (sessions.length === 0) {
      console.log('KRX is closed; no observed PointA plan was generated.');
    } else if (sessions.length !== 1) {
      throw new Error('장전 PointA 판단은 거래일 한 건만 생성할 수 있습니다.');
    } else {
      const store = marketIntelligenceStore(process.env.SUPABASE_URL, process.env.SUPABASE_SECRET_KEY);
      const {decision, plan} = await recordPointAObserved(sessions[0], {store, key: process.env.OPENAI_API_KEY});
      console.log(decision.target_date, decision.ticker, decision.opinion.action,
        plan.version, plan.opinion.action, 'observed');
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'PointA pre-open decision failed.');
    process.exitCode = 1;
  }
}
