import {isAllowedRequestOrigin} from '../local-origin.mjs';
import {TICKERS} from '../../dashboard/swing/policy-lab/runtime/contracts.mjs';
import {AGENT_MODES, AGENT_VERSION, isAgentDay, validAgentDecision} from '../../dashboard/swing/policy-lab/runtime/agentic-decisions.mjs';
import {openTime, timestamp} from '../../dashboard/swing/policy-lab/runtime/v3-market.mjs';
import {kstDate} from '../../dashboard/swing/policy-lab/runtime/macro-context.mjs';
import {POINT_A} from '../../dashboard/swing/policy-lab/runtime/point-a.mjs';
import {adjustedLadder, orderPlanPolicy} from '../../dashboard/swing/policy-lab/runtime/order-plans.mjs';
import {createPrismLocalStore} from '../../tools/prism_local_store.mjs';
import {apiUsageProviderTransport} from '../../api-usage/recorder.mjs';
import {AgentDecisionError, agentDecisionErrorPayload, hasLocalKrxSession, isKrxWeekday,
  readAgentDecisions, readAgentJournalJob, submitAgentJournalJob} from '../../tools/agent_daily_decisions.mjs';
import {generateOrderPlan, orderPlanVersion, readOrderPlans} from '../../tools/agent_order_plans.mjs';

const reply = (body, status = 200) => Response.json(body, {status, headers: {'Cache-Control': 'private, no-store'}});
const errorReply = error => {
  const result = agentDecisionErrorPayload(error);
  return reply(result.body, result.status);
};
const VERSION_PATTERN = /^L4-v[0-9]+:[a-f0-9]{64}$/;
const conflictMessage = code => ({
  JOB_IN_PROGRESS: '같은 일자 계획 생성 작업이 이미 진행 중입니다.',
  JOB_INTERRUPTED: '중단된 작업을 확인한 뒤 명시적으로 다시 요청하세요.',
  JOB_RETRY_REQUIRED: '이전 작업 상태를 확인한 뒤 명시적으로 다시 요청하세요.',
  JOB_ALREADY_SUBMITTED: '같은 생성 요청이 이미 접수됐습니다.',
  IDEMPOTENCY_CONFLICT: '재시도 기준 작업을 확인하세요.',
}[code] ?? '이미 저장된 주문 계획이 있습니다.');

function validateRange(params) {
  const date = params.get('date');
  const startParam = params.get('start');
  const endParam = params.get('end');
  if ((date !== null && (startParam !== null || endParam !== null))
      || (endParam !== null && startParam === null)) return null;
  const start = date ?? startParam ?? undefined;
  const end = date ?? (startParam === null ? undefined : endParam ?? startParam);
  if ((start !== undefined && !isAgentDay(start)) || (end !== undefined && !isAgentDay(end))
      || (start && end && start > end)) return null;
  return {start, end};
}

function windowConflict(date, mode, now) {
  if (date > kstDate(now)) return new AgentDecisionError('거래일이 아직 시작되지 않았습니다.', 400,
    undefined, 'INVALID_REQUEST');
  const open = openTime(date, 540), deadline = openTime(date, 530);
  if (mode === 'observed' ? kstDate(now) !== date || now >= deadline : now < open) {
    return new AgentDecisionError('08:50 장전 마감 또는 과거 복원 생성 시간을 벗어났습니다.',
      409, undefined, 'PREOPEN_WINDOW_CLOSED');
  }
  return null;
}

async function recoveredL4(store, job, day) {
  const [row] = await readOrderPlans(store, job.ticker, job.version, {
    start: day, mode: job.mode, limit: 10,
  });
  return row?.target_date === day ? row : null;
}

export default async function handler(request, context = {}) {
  if (!['GET', 'POST'].includes(request.method)) return reply({code: 'METHOD_NOT_ALLOWED', message: 'GET과 POST 요청을 지원합니다.'}, 405);
  const url = new URL(request.url);
  const params = url.searchParams;
  const store = context.store ?? createPrismLocalStore();
  const clock = context.clock ?? Date.now;

  if (request.method === 'GET' && params.has('jobId')) {
    try {
      const job = await readAgentJournalJob(store, params.get('jobId'), {
        kindPrefix: 'l4', recoverArtifact: (record, day) => recoveredL4(store, record, day), clock,
      });
      return job ? reply(job) : reply({code: 'JOB_NOT_FOUND', message: '작업 기록을 찾지 못했습니다.'}, 404);
    } catch {
      return reply({code: 'STORAGE_UNAVAILABLE', message: '작업 상태를 읽지 못했습니다.'}, 503);
    }
  }

  const ticker = params.get('ticker');
  if (request.method === 'GET') {
    const range = validateRange(params);
    const mode = params.get('mode');
    const version = params.get('version');
    const versions = params.get('versions');
    if (ticker !== POINT_A.dataset.ticker || !TICKERS.has(ticker) || !range
        || (mode !== null && !AGENT_MODES.includes(mode))
        || (version !== null && version !== 'all' && !VERSION_PATTERN.test(version))
        || (versions !== null && versions !== 'all')
        || (version !== null && versions !== null)) {
      return reply({code: 'INVALID_QUERY', message: '주문 계획 종목, 일자, 모드 또는 버전을 확인하세요.'}, 400);
    }
    try {
      const selectedVersion = versions === 'all' || version === 'all'
        ? 'all' : version ?? orderPlanVersion(POINT_A.policy);
      const rows = await readOrderPlans(store, ticker, selectedVersion, {...range, mode: mode ?? undefined});
      if (params.get('detail') === '1') return reply(rows);
      return reply(rows.map(({target_date, mode: rowMode, version: rowVersion, opinion, completed_at}) => ({
        target_date, mode: rowMode, version: rowVersion, action: opinion?.action, completed_at,
      })));
    } catch (error) { return error instanceof AgentDecisionError ? errorReply(error)
      : reply({code: 'STORAGE_UNAVAILABLE', message: '로컬 기록을 읽거나 저장하지 못했습니다.'}, 503); }
  }

  if (!isAllowedRequestOrigin(request.headers.get('origin'), url.origin, process.env.PRISM_LOCAL_PUBLIC_ORIGIN)) {
    return reply({code: 'INVALID_ORIGIN', message: '요청 출처를 확인하세요.'}, 403);
  }
  let input;
  try {
    const body = await request.text();
    if (Buffer.byteLength(body) > 8192) return reply({code: 'INVALID_REQUEST', message: '주문 계획 요청이 너무 큽니다.'}, 413);
    input = JSON.parse(body);
  } catch {
    return reply({code: 'INVALID_REQUEST', message: '주문 계획 요청 형식을 확인하세요.'}, 400);
  }
  const tickerInput = input?.ticker;
  let policy;
  try { policy = orderPlanPolicy(input?.policy); } catch {
    return reply({code: 'INVALID_REQUEST', message: '주문 계획 종목 또는 정책을 확인하세요.'}, 400);
  }
  const {date, mode} = input ?? {};
  if (tickerInput !== POINT_A.dataset.ticker || !TICKERS.has(tickerInput)
      || !isAgentDay(date) || !isKrxWeekday(date) || !AGENT_MODES.includes(mode)) {
    return reply({code: 'INVALID_REQUEST', message: '종목, 거래일 또는 모드를 확인하세요.'}, 400);
  }
  const version = orderPlanVersion(policy);
  if (input.version !== undefined && input.version !== version) {
    return reply({code: 'POLICY_VERSION_MISMATCH', message: '요청 정책과 주문 계획 버전이 다릅니다.'}, 409);
  }
  const now = clock();
  const conflict = windowConflict(date, mode, now);
  if (conflict) return errorReply(conflict);
  const key = context.key ?? process.env.OPENAI_API_KEY;
  if (!key?.trim()) return reply({code: 'PROVIDER_NOT_CONFIGURED', message: '로컬 모델 연결이 설정되지 않았습니다.'}, 503);

  try {
    if (!await hasLocalKrxSession(store, tickerInput, date)) {
      return reply({code: 'SESSION_UNVERIFIED', message: '로컬 장중 달력 자료에서 해당 거래일을 확인할 수 없습니다.'}, 422);
    }
    const [a1] = await readAgentDecisions(store, tickerInput, {start: date, mode, version: AGENT_VERSION});
    const a1Completed = timestamp(a1?.completed_at);
    const deadline = openTime(date, 530);
    if (!validAgentDecision(a1, tickerInput, mode) || a1Completed > now
        || (mode === 'observed' && a1Completed >= deadline)) {
      return reply({code: 'A1_REQUIRED', message: '해당 일자의 유효한 A1 판단을 먼저 완료해야 합니다.'}, 422);
    }
    const [existing] = await readOrderPlans(store, tickerInput, version, {start: date, mode, limit: 10});
    if (existing) return reply({code: 'ARTIFACT_EXISTS', message: '해당 일자·모드 주문 계획이 이미 있습니다.'}, 409);
    const accepted = await submitAgentJournalJob(store, {
      kind: 'l4-single', ticker: tickerInput, dates: [date], mode, version,
      retryOf: input.retryOf ?? null, clock, recoverArtifact: (job, day) => recoveredL4(store, job, day),
      work: day => generateOrderPlan({store, key, ticker: tickerInput, date: day, mode, policy,
        fetcher: context.fetcher ?? apiUsageProviderTransport, clock}),
    });
    if (accepted.httpStatus !== 202) {
      return reply({accepted: false, code: accepted.code, message: conflictMessage(accepted.code), job: accepted.job}, 409);
    }
    return reply({accepted: true, ...accepted.job, adjustment: null}, 202);
  } catch (error) { return error instanceof AgentDecisionError ? errorReply(error)
      : reply({code: 'STORAGE_UNAVAILABLE', message: '로컬 기록을 읽거나 저장하지 못했습니다.'}, 503); }
}
