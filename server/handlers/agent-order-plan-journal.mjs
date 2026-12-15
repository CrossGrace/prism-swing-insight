import {isAllowedRequestOrigin} from '../local-origin.mjs';
import {TICKERS} from '../../dashboard/swing/policy-lab/runtime/contracts.mjs';
import {AGENT_VERSION, isAgentDay, validAgentDecision} from '../../dashboard/swing/policy-lab/runtime/agentic-decisions.mjs';
import {kstDate} from '../../dashboard/swing/policy-lab/runtime/macro-context.mjs';
import {POINT_A} from '../../dashboard/swing/policy-lab/runtime/point-a.mjs';
import {orderPlanPolicy} from '../../dashboard/swing/policy-lab/runtime/order-plans.mjs';
import {createPrismLocalStore} from '../../tools/prism_local_store.mjs';
import {apiUsageProviderTransport} from '../../api-usage/recorder.mjs';
import {AgentDecisionError, agentDecisionErrorPayload, hasLocalKrxSession,
  isKrxWeekday, readAgentDecisions, readAgentJournalJob, submitAgentJournalJob} from '../../tools/agent_daily_decisions.mjs';
import {generateOrderPlan, orderPlanVersion, readOrderPlans} from '../../tools/agent_order_plans.mjs';

export const config = {background: true};
const reply = (body, status = 200) => Response.json(body, {status, headers: {'Cache-Control': 'private, no-store'}});
const errorReply = error => {
  const result = agentDecisionErrorPayload(error);
  return reply(result.body, result.status);
};
const conflictMessage = code => ({
  JOB_IN_PROGRESS: '같은 날짜 계획 작업이 이미 진행 중입니다.',
  JOB_INTERRUPTED: '중단된 작업을 확인한 뒤 명시적으로 다시 요청하세요.',
  JOB_RETRY_REQUIRED: '이전 작업 상태를 확인한 뒤 명시적으로 다시 요청하세요.',
  JOB_ALREADY_SUBMITTED: '같은 생성 요청이 이미 접수됐습니다.',
  IDEMPOTENCY_CONFLICT: '재시도 기준 작업을 확인하세요.',
}[code] ?? '생성할 PointA 일별 계획이 없습니다.');

async function recoveredL4(store, job, day) {
  const [row] = await readOrderPlans(store, job.ticker, job.version, {
    start: day, mode: job.mode, limit: 10,
  });
  return row?.target_date === day ? row : null;
}

export default async function handler(request, context = {}) {
  const url = new URL(request.url);
  const store = context.store ?? createPrismLocalStore();
  const clock = context.clock ?? Date.now;
  if (request.method === 'GET' && url.searchParams.has('jobId')) {
    try {
      const job = await readAgentJournalJob(store, url.searchParams.get('jobId'), {
        kindPrefix: 'l4', recoverArtifact: (record, day) => recoveredL4(store, record, day), clock,
      });
      return job ? reply(job) : reply({code: 'JOB_NOT_FOUND', message: '작업 기록을 찾지 못했습니다.'}, 404);
    } catch {
      return reply({code: 'STORAGE_UNAVAILABLE', message: '작업 상태를 읽지 못했습니다.'}, 503);
    }
  }
  if (request.method !== 'POST') return reply({code: 'METHOD_NOT_ALLOWED', message: 'POST 요청 또는 jobId 조회를 지원합니다.'}, 405);
  if (!isAllowedRequestOrigin(request.headers.get('origin'), url.origin, process.env.PRISM_LOCAL_PUBLIC_ORIGIN)) return reply({code: 'INVALID_ORIGIN', message: '요청 출처를 확인하세요.'}, 403);
  let input;
  try {
    const body = await request.text();
    if (Buffer.byteLength(body) > 32_768) return reply({code: 'INVALID_REQUEST', message: '주문 계획 요청이 너무 큽니다.'}, 413);
    input = JSON.parse(body);
  } catch {
    return reply({code: 'INVALID_REQUEST', message: '주문 계획 요청 형식을 확인하세요.'}, 400);
  }
  const {ticker, dates} = input ?? {};
  const today = kstDate(clock());
  if (ticker !== POINT_A.dataset.ticker || !TICKERS.has(ticker) || !Array.isArray(dates)
      || !dates.length || dates.length > 63 || dates.some(day => !isAgentDay(day) || !isKrxWeekday(day) || day >= today)
      || new Set(dates).size !== dates.length || dates.some((day, index) => index > 0 && dates[index - 1] >= day)
      || Date.parse(dates.at(-1)) - Date.parse(dates[0]) > 110 * 86_400_000) {
    return reply({code: 'INVALID_RANGE', message: 'OCI홀딩스의 정렬된 과거 거래일 1~63개를 확인하세요.'}, 400);
  }
  let policy;
  try { policy = orderPlanPolicy(input.policy); } catch {
    return reply({code: 'INVALID_REQUEST', message: '주문 계획 정책을 확인하세요.'}, 400);
  }
  const version = orderPlanVersion(policy);
  if (version !== orderPlanVersion(POINT_A.policy)) {
    return reply({code: 'POLICY_VERSION_MISMATCH', message: 'PointA 기준 정책과 일치하는 계획만 생성할 수 있습니다.'}, 400);
  }
  const key = context.key ?? process.env.OPENAI_API_KEY;
  if (!key?.trim()) return reply({code: 'PROVIDER_NOT_CONFIGURED', message: '로컬 모델 연결이 설정되지 않았습니다.'}, 503);

  try {
    const sessions = await Promise.all(dates.map(day => hasLocalKrxSession(store, ticker, day)));
    const invalidSessions = dates.filter((_, index) => !sessions[index]);
    if (invalidSessions.length) {
      return reply({code: 'SESSION_UNVERIFIED', message: '일부 날짜를 로컬 KRX 자료로 확인할 수 없습니다.',
        dates: invalidSessions}, 422);
    }
    const start = dates[0], end = dates.at(-1);
    const [a1Rows, existing] = await Promise.all([
      readAgentDecisions(store, ticker, {start, end, mode: 'retrospective', version: AGENT_VERSION}),
      readOrderPlans(store, ticker, version, {start, end, mode: 'retrospective'}),
    ]);
    const validA1 = new Set(a1Rows.filter(row => dates.includes(row.target_date)
      && validAgentDecision(row, ticker, 'retrospective')).map(row => row.target_date));
    const missingA1 = dates.filter(day => !validA1.has(day));
    if (missingA1.length) {
      return reply({code: 'A1_REQUIRED', message: '모든 거래일의 유효한 A1 장전 판단을 먼저 생성하세요.',
        missing: missingA1}, 422);
    }
    const recorded = new Set(existing.filter(row => dates.includes(row.target_date)).map(row => row.target_date));
    const pending = dates.filter(day => !recorded.has(day));
    if (!pending.length) return reply({code: 'ARTIFACT_EXISTS', message: '생성할 PointA 일별 계획이 없습니다.'}, 409);
    const accepted = await submitAgentJournalJob(store, {
      kind: 'l4-journal', ticker, dates: pending, idempotencyDates: dates, mode: 'retrospective', version,
      retryOf: input.retryOf ?? null, clock, concurrency: 3,
      recoverArtifact: (job, day) => recoveredL4(store, job, day),
      work: day => generateOrderPlan({store, key, ticker, date: day, mode: 'retrospective', policy,
        fetcher: context.fetcher ?? apiUsageProviderTransport, clock}),
    });
    if (accepted.httpStatus !== 202) {
      return reply({accepted: false, code: accepted.code, message: conflictMessage(accepted.code), job: accepted.job}, 409);
    }
    return reply({accepted: true, ...accepted.job}, 202);
  } catch (error) {
    if (error instanceof AgentDecisionError) return errorReply(error);
    return reply({code: 'STORAGE_UNAVAILABLE', message: 'PointA 일별 계획 작업을 시작하지 못했습니다.'}, 503);
  }
}
