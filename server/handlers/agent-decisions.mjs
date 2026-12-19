import {paperDecision} from '../paper-decision.mjs';
import {PaperError} from '../paper-intelligence.mjs';
import {isAllowedRequestOrigin} from '../local-origin.mjs';
import {COMPANIES} from '../../dashboard/swing/policy-lab/market-intelligence-config.mjs';
import {AGENT_MODES, AGENT_VERSION, AGENT_VERSIONS, isAgentDay, validAgentDecision} from '../../dashboard/swing/policy-lab/runtime/agentic-decisions.mjs';
import {openTime, timestamp} from '../../dashboard/swing/policy-lab/runtime/v3-market.mjs';
import {kstDate} from '../../dashboard/swing/policy-lab/runtime/macro-context.mjs';
import {createPrismLocalStore} from '../../tools/prism_local_store.mjs';
import {AgentDecisionError, agentDecisionErrorPayload, generateAgentDecision, hasLocalKrxSession, isKrxWeekday,
  readAgentDecisions, readAgentJournalJob, submitAgentJournalJob} from '../../tools/agent_daily_decisions.mjs';

const reply = (body, status = 200) => Response.json(body, {status, headers: {'Cache-Control': 'private, no-store'}});
const errorReply = error => {
  const result = agentDecisionErrorPayload(error);
  return reply(result.body, result.status);
};

async function recoveredA1(store, job, day) {
  const [row] = await readAgentDecisions(store, job.ticker, {
    start: day, mode: job.mode, version: job.version,
  });
  return validAgentDecision(row, job.ticker, job.mode, job.version) ? row : null;
}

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

const conflictMessage = code => ({
  JOB_IN_PROGRESS: '같은 일자 생성 작업이 이미 진행 중입니다.',
  JOB_INTERRUPTED: '중단된 작업을 확인한 뒤 명시적으로 다시 요청하세요.',
  JOB_RETRY_REQUIRED: '이전 작업 상태를 확인한 뒤 명시적으로 다시 요청하세요.',
  JOB_ALREADY_SUBMITTED: '같은 생성 요청이 이미 접수됐습니다.',
  IDEMPOTENCY_CONFLICT: '재시도 기준 작업을 확인하세요.',
}[code] ?? '이미 저장된 판단 기록이 있습니다.');

export default async function handler(request, context = {}) {
  if (!['GET', 'POST'].includes(request.method)) return reply({code: 'METHOD_NOT_ALLOWED', message: 'GET, POST 요청을 지원합니다.'}, 405);
  const url = new URL(request.url);
  const params = url.searchParams;
  const ticker = params.get('ticker');
  if (request.method === 'POST' && params.getAll('mode').includes('paper')) {
    if (!isAllowedRequestOrigin(request.headers.get('origin'), url.origin, process.env.PRISM_LOCAL_PUBLIC_ORIGIN))
      return reply({code: 'INVALID_ORIGIN'}, 403);
    if (params.size !== 3 || !Object.hasOwn(COMPANIES, ticker) || !isAgentDay(params.get('date')))
      return reply({code: 'INVALID_REQUEST'}, 400);
    try {
      return reply(await paperDecision(context.paper, ticker, params.get('date')));
    } catch (error) {
      if (!(error instanceof PaperError)) return reply({code: 'STORAGE_UNAVAILABLE'}, 503);
      const code = error.message;
      const unavailable = ['MI_UNAVAILABLE', 'MI_HTTP', 'MI_TRANSPORT', 'PAPER_TRANSPORT'].includes(code);
      return reply({code}, code === 'PAPER_DISABLED' ? 403 : unavailable ? 503 : 409);
    }
  }
  const store = context.store ?? createPrismLocalStore();
  const clock = context.clock ?? Date.now;

  if (request.method === 'GET' && params.has('jobId')) {
    try {
      const job = await readAgentJournalJob(store, params.get('jobId'), {
        kindPrefix: 'a1', recoverArtifact: (record, day) => recoveredA1(store, record, day), clock,
      });
      return job ? reply(job) : reply({code: 'JOB_NOT_FOUND', message: '작업 기록을 찾지 못했습니다.'}, 404);
    } catch {
      return reply({code: 'STORAGE_UNAVAILABLE', message: '작업 상태를 읽지 못했습니다.'}, 503);
    }
  }

  if (!Object.hasOwn(COMPANIES, ticker)) return reply({code: 'INVALID_REQUEST', message: '종목을 확인하세요.'}, 400);
  const mode = params.get('mode');
  const version = params.get('version');
  const versions = params.get('versions');

  if (request.method === 'GET') {
    const range = validateRange(params);
    if (!range || (mode !== null && !AGENT_MODES.includes(mode))
        || (version !== null && !AGENT_VERSIONS.includes(version))
        || (versions !== null && versions !== 'all') || (version !== null && versions !== null)) {
      return reply({code: 'INVALID_QUERY', message: '종목, 날짜, 모드 또는 판단 버전을 확인하세요.'}, 400);
    }
    try {
      const rows = await readAgentDecisions(store, ticker, {...range, mode: mode ?? undefined,
        version: version ?? AGENT_VERSION, versions: versions ?? 'current'});
      return reply(params.has('date') ? rows : rows.map(({evidence, usage, ...row}) => row));
    } catch (error) { return error instanceof AgentDecisionError ? errorReply(error)
      : reply({code: 'STORAGE_UNAVAILABLE', message: '로컬 기록을 읽거나 저장하지 못했습니다.'}, 503); }
  }

  if (!isAllowedRequestOrigin(request.headers.get('origin'), url.origin, process.env.PRISM_LOCAL_PUBLIC_ORIGIN)) {
    return reply({code: 'INVALID_ORIGIN', message: '요청 출처를 확인하세요.'}, 403);
  }
  const date = params.get('date');
  if (date === null || params.has('start') || params.has('end') || !isAgentDay(date)
      || !isKrxWeekday(date) || !AGENT_MODES.includes(mode)
      || (version !== null && version !== AGENT_VERSION) || versions !== null) {
    return reply({code: 'INVALID_REQUEST', message: '일자, 모드 또는 판단 버전을 확인하세요.'}, 400);
  }
  const now = clock();
  const conflict = windowConflict(date, mode, now);
  if (conflict) return errorReply(conflict);
  const key = context.key ?? process.env.OPENAI_API_KEY;
  if (!key?.trim()) return reply({code: 'PROVIDER_NOT_CONFIGURED', message: '로컬 모델 연결이 설정되지 않았습니다.'}, 503);

  try {
    if (!await hasLocalKrxSession(store, ticker, date)) {
      return reply({code: 'SESSION_UNVERIFIED', message: '로컬 장중 달력 자료에서 해당 거래일을 확인할 수 없습니다.'}, 422);
    }
    const [existing] = await readAgentDecisions(store, ticker, {start: date, mode, version: AGENT_VERSION});
    if (existing) return reply({code: 'ARTIFACT_EXISTS', message: '해당 일자·모드 판단 기록이 이미 있습니다.'}, 409);
    const accepted = await submitAgentJournalJob(store, {
      kind: 'a1-single', ticker, dates: [date], mode, version: AGENT_VERSION,
      retryOf: params.get('retryOf'), clock, recoverArtifact: (job, day) => recoveredA1(store, job, day),
      work: day => generateAgentDecision({store, key, ticker, date: day, mode,
        fetcher: context.fetcher ?? fetch, clock}),
    });
    if (accepted.httpStatus !== 202) {
      return reply({accepted: false, code: accepted.code, message: conflictMessage(accepted.code), job: accepted.job}, 409);
    }
    return reply({accepted: true, ...accepted.job}, 202);
  } catch (error) { return error instanceof AgentDecisionError ? errorReply(error)
      : reply({code: 'STORAGE_UNAVAILABLE', message: '로컬 기록을 읽거나 저장하지 못했습니다.'}, 503); }
}
