import {isAllowedRequestOrigin} from '../local-origin.mjs';
import {TICKERS} from '../../dashboard/swing/policy-lab/runtime/contracts.mjs';
import {AGENT_VERSION, isAgentDay, validAgentDecision} from '../../dashboard/swing/policy-lab/runtime/agentic-decisions.mjs';
import {kstDate} from '../../dashboard/swing/policy-lab/runtime/macro-context.mjs';
import {createPrismLocalStore} from '../../tools/prism_local_store.mjs';
import {apiUsageProviderTransport} from '../../api-usage/recorder.mjs';
import {AgentDecisionError, agentDecisionErrorPayload, generateAgentDecision, hasLocalKrxSession,
  isKrxWeekday, readAgentDecisions, readAgentJournalJob, submitAgentJournalJob} from '../../tools/agent_daily_decisions.mjs';
import {ARCHIVE} from '../../tools/local_market_intelligence_store.mjs';

export const config = {background: true};
const reply = (body, status = 200) => Response.json(body, {status, headers: {'Cache-Control': 'private, no-store'}});
const errorReply = error => {
  const result = agentDecisionErrorPayload(error);
  return reply(result.body, result.status);
};
const conflictMessage = code => ({
  JOB_IN_PROGRESS: '같은 날짜 시황 작업이 이미 진행 중입니다.',
  JOB_INTERRUPTED: '중단된 작업을 확인한 뒤 명시적으로 다시 요청하세요.',
  JOB_RETRY_REQUIRED: '이전 작업 상태를 확인한 뒤 명시적으로 다시 요청하세요.',
  JOB_ALREADY_SUBMITTED: '같은 생성 요청이 이미 접수됐습니다.',
  IDEMPOTENCY_CONFLICT: '재시도 기준 작업을 확인하세요.',
}[code] ?? '생성할 누락 기록이 없습니다.');

async function recoveredA1(store, job, day) {
  const [row] = await readAgentDecisions(store, job.ticker, {
    start: day, mode: job.mode, version: job.version,
  });
  return validAgentDecision(row, job.ticker, job.mode, job.version) ? row : null;
}

export default async function handler(request, context = {}) {
  const url = new URL(request.url);
  const store = context.store ?? createPrismLocalStore();
  const clock = context.clock ?? Date.now;
  if (request.method === 'GET' && url.searchParams.has('jobId')) {
    try {
      const job = await readAgentJournalJob(store, url.searchParams.get('jobId'), {
        kindPrefix: 'a1', recoverArtifact: (record, day) => recoveredA1(store, record, day), clock,
      });
      return job ? reply(job) : reply({code: 'JOB_NOT_FOUND', message: '작업 기록을 찾지 못했습니다.'}, 404);
    } catch {
      return reply({code: 'STORAGE_UNAVAILABLE', message: '작업 상태를 읽지 못했습니다.'}, 503);
    }
  }
  if (request.method !== 'POST') return reply({code: 'METHOD_NOT_ALLOWED', message: 'GET과 POST 요청을 지원합니다.'}, 405);
  if (!isAllowedRequestOrigin(request.headers.get('origin'), url.origin, process.env.PRISM_LOCAL_PUBLIC_ORIGIN)) return reply({code: 'INVALID_ORIGIN', message: '요청 출처를 확인하세요.'}, 403);
  let input;
  try {
    const body = await request.text();
    if (Buffer.byteLength(body) > 4096) return reply({code: 'INVALID_REQUEST', message: '분석 기간 요청이 너무 큽니다.'}, 413);
    input = JSON.parse(body);
  } catch {
    return reply({code: 'INVALID_REQUEST', message: '분석 기간 요청 형식을 확인하세요.'}, 400);
  }
  const {ticker, start, end} = input ?? {};
  const today = kstDate(clock());
  if (!TICKERS.has(ticker) || !isAgentDay(start) || !isAgentDay(end) || start > end
      || end > today || Date.parse(end) - Date.parse(start) > 62 * 86_400_000) {
    return reply({code: 'INVALID_RANGE', message: '종목과 시작·종료일을 확인하세요. 한 번에 최대 63일을 조회할 수 있습니다.'}, 400);
  }
  const key = context.key ?? process.env.OPENAI_API_KEY;
  if (!key?.trim()) return reply({code: 'PROVIDER_NOT_CONFIGURED', message: '로컬 모델 연결이 설정되지 않았습니다.'}, 503);

  try {
    const archived = await store(ARCHIVE, {ticker: 'eq.' + ticker,
      and: '(report_date.gte.' + start + ',report_date.lte.' + end + ')',
      select: 'report_date', order: 'report_date.asc', limit: 120});
    const sessions = [...new Set(archived.map(row => row.report_date)
      .filter(day => isKrxWeekday(day) && day >= start && day <= end && day < today))];
    if (!sessions.length) {
      return reply({code: 'SESSION_DATA_MISSING', message: '기간 내 로컬 KRX 거래일 자료가 없습니다.'}, 422);
    }
    if (sessions.length > 63 || archived.length >= 120) {
      return reply({code: 'RANGE_TOO_LARGE', message: '조회 범위를 줄여 주세요.'}, 400);
    }
    const existing = await readAgentDecisions(store, ticker, {start, end,
      mode: 'retrospective', version: AGENT_VERSION});
    const recorded = new Set(existing.filter(row => sessions.includes(row.target_date)
      && validAgentDecision(row, ticker, 'retrospective')).map(row => row.target_date));
    const pending = sessions.filter(day => !recorded.has(day));
    if (!pending.length) return reply({code: 'ARTIFACT_EXISTS', message: '생성할 누락 기록이 없습니다.'}, 409);
    const missingSessions = [];
    for (const day of pending) if (!await hasLocalKrxSession(store, ticker, day)) missingSessions.push(day);
    if (missingSessions.length) {
      return reply({code: 'SESSION_UNVERIFIED', message: '일부 날짜를 로컬 KRX 자료로 확인할 수 없습니다.',
        dates: missingSessions}, 422);
    }
    const accepted = await submitAgentJournalJob(store, {
      kind: 'a1-journal', ticker, dates: pending, idempotencyDates: sessions, mode: 'retrospective', version: AGENT_VERSION,
      retryOf: input.retryOf ?? null, clock, concurrency: 3,
      recoverArtifact: (job, day) => recoveredA1(store, job, day),
      work: day => generateAgentDecision({store, key, ticker, date: day, mode: 'retrospective',
        fetcher: context.fetcher ?? apiUsageProviderTransport, clock}),
    });
    if (accepted.httpStatus !== 202) {
      return reply({accepted: false, code: accepted.code, message: conflictMessage(accepted.code), job: accepted.job}, 409);
    }
    return reply({accepted: true, ...accepted.job}, 202);
  } catch (error) {
    if (error instanceof AgentDecisionError) return errorReply(error);
    return reply({code: 'STORAGE_UNAVAILABLE', message: '일별 시황 기록을 시작하지 못했습니다.'}, 503);
  }
}
