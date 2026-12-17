import {AGENT_ACTIONS, AGENT_VERSION} from '../dashboard/swing/policy-lab/runtime/agentic-decisions.mjs';
import {kstDate} from '../dashboard/swing/policy-lab/runtime/macro-context.mjs';
import {openTime} from '../dashboard/swing/policy-lab/runtime/v3-market.mjs';
import {sessions} from '../tools/krx_sessions_2026.mjs';
import {digest, preopenDeadline} from '../tools/local_market_intelligence_verification.mjs';
import {check, paperEvidence, PaperError, utc} from './paper-intelligence.mjs';
import {cumulativeContext} from './paper-context.mjs';

const table = 'prism_agent_paper_decisions';
const active = new Set();
const iso = ms => utc(new Date(ms).toISOString());

export function validOpinion(opinion, evidence) {
  return opinion && Object.keys(opinion).sort().join() === 'action,company,evidence_ids,market,rationale,sector'
    && typeof opinion.action === 'string' && Object.hasOwn(AGENT_ACTIONS, opinion.action)
    && ['market','sector','company','rationale'].every(k =>
      typeof opinion[k] === 'string' && opinion[k].trim() && opinion[k].length <= 1000)
    && Array.isArray(opinion.evidence_ids) && opinion.evidence_ids.length > 0 && opinion.evidence_ids.length <= 8
    && opinion.evidence_ids.every(id => evidence.some(e => e.id === id));
}

async function insert(store, row) {
  const saved = await store(table, {}, {method: 'POST', body: JSON.stringify(row),
    prefer: 'resolution=ignore-duplicates,return=representation'});
  return saved.length === 1;
}

function verify(record, request, claim, now, deadline) {
  const invalid = 'PAPER_INVALID_RECORD';
  check(record && record.id === claim.id + ':result' && record.requestHash === digest(request)
    && validOpinion(record.opinion, request.evidence), invalid);
  let sent, completed, reserved;
  try {
    reserved = utc(claim.sent);
    sent = utc(record.sent);
    completed = utc(record.completed);
  } catch { throw new PaperError(invalid); }
  check(sent === reserved && sent >= request.asOf && completed >= sent && completed <= iso(now)
    && completed < iso(deadline) && completed <= iso(Date.parse(sent) + 45_000), invalid);
  const core = {id: record.id, requestHash: digest(request), sent, completed, opinion: record.opinion};
  check(record.responseHash === digest(core), invalid);
  return {...core, responseHash: record.responseHash, mode: 'paper', pit: false,
    ticker: request.ticker, date: request.date, asOf: request.asOf,
    ...(request.coverage && {coverage: request.coverage}),
    sources: request.evidence.map(({facts, ...source}) => source)};
}

// Server-only capability. No default model, credentials, order plan or observed replay.
export async function paperDecision(paper, ticker, date) {
  check(paper?.enabled === true, 'PAPER_DISABLED');
  const {asOf: raw, maxAgeMs, decide, policy, store, clock = Date.now} = paper;
  check(typeof store === 'function' && typeof decide === 'function'
    && typeof policy === 'string' && /^[\w.-]{1,64}$/.test(policy)
    && Number.isSafeInteger(maxAgeMs) && maxAgeMs > 0 && maxAgeMs <= 86400000, 'PAPER_CONFIG');
  check(sessions.includes(date), 'SESSION_UNVERIFIED');
  const deadline = preopenDeadline(date);
  const asOf = utc(raw);
  const cumulative = paper.contextMode === 'cumulative-v1';
  check(paper.contextMode === undefined || cumulative, 'PAPER_CONFIG');
  const id = [cumulative ? 'paper-context-v1' : 'paper-v1', AGENT_VERSION, ticker, date].join(':');
  function current() {
    const now = clock();
    check(Number.isSafeInteger(now) && kstDate(now) === date && now < deadline
      && asOf >= iso(openTime(date, 0)) && asOf <= iso(now), 'PAPER_WINDOW');
    check(now - Date.parse(asOf) <= maxAgeMs, 'MI_STALE');
    return now;
  }
  current();
  check(!active.has(id), 'PAPER_BUSY');
  active.add(id);
  try {
    const input = {ticker, date, asOf};
    const {evidence, coverage} = cumulative ? await cumulativeContext(paper, input)
      : {evidence: await paperEvidence(paper, input)};
    // v1 has no sealed contemporaneous receipt, even for a complete archive.
    check(!paper.requireObserved && policy !== 'point-b-research-v2', 'MI_UNSEALED');
    const request = {mode: 'paper', pit: false, api: 1, lane: 'archive',
      version: AGENT_VERSION, policy, ticker, date, asOf, evidence, ...(coverage && {coverage})};
    const requestHash = digest(request);
    const read = async key => (await store(table, {id: 'eq.' + key, limit: 1}))[0];
    function fresh() {
      const now = current();
      check(evidence.every(e => e.kind === 'summary' || (cumulative && e.freshness === 'last_known')
        || now - Date.parse(e.captured) <= maxAgeMs), 'MI_STALE');
      return now;
    }
    const sent = fresh();
    // Durable reservation before dispatch. An interrupted attempt is never retried silently.
    const claim = {id, requestHash, sent: iso(sent)};
    if (!await insert(store, claim)) {
      const prior = await read(id);
      check(prior?.id === id && prior.requestHash === requestHash, 'PAPER_CONFLICT');
      const record = await read(id + ':result');
      check(record, 'PAPER_UNRESOLVED');
      return verify(record, request, prior, fresh(), deadline);
    }
    check(!await read(id + ':result'), 'PAPER_CONFLICT');
    const dispatch = fresh();
    const remaining = Math.min(sent + 45_000, deadline) - dispatch;
    check(dispatch >= sent && remaining > 0, 'PAPER_TIMING');
    let timer, opinion;
    try {
      const signal = AbortSignal.timeout(remaining);
      opinion = await Promise.race([decide(structuredClone(request), {signal}),
        new Promise((_, reject) => { timer = setTimeout(reject, remaining); })]);
    } catch { throw new PaperError('PAPER_TRANSPORT'); }
    finally { clearTimeout(timer); }
    const completed = fresh();
    check(completed >= dispatch && completed - sent <= 45_000, 'PAPER_TIMING');
    check(validOpinion(opinion, evidence), 'PAPER_INVALID_OPINION');
    const core = {id: id + ':result', requestHash, sent: claim.sent, completed: iso(completed), opinion};
    const result = {...core, responseHash: digest(core)};
    check(await insert(store, result), 'PAPER_CONFLICT');
    const saved = await read(result.id);
    check(saved?.responseHash === result.responseHash, 'PAPER_CONFLICT');
    return verify(saved, request, claim, fresh(), deadline);
  } finally { active.delete(id); }
}
