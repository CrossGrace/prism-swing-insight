import {bounds, closures} from './krx_sessions_2026.mjs';
import {checkCutoff, freezePointBCutoff, micros} from './point_b_cutoff.mjs';
import { verifiedRead } from './market_intelligence_tables.mjs';
import { verifiedProjection, exportObservedPreopen, validatePacketV1, validateSnapshotV1 } from './market_intelligence_preopen.mjs';
import { isAgentDay } from '../dashboard/swing/policy-lab/runtime/agentic-decisions.mjs';
import { createHash } from 'node:crypto';
import { generateAgentDecision, DECISIONS } from './agent_daily_decisions.mjs';
import { generateOrderPlan } from './agent_order_plans.mjs';
import { MACRO, REPORTS } from './market_intelligence_store.mjs';
import { canonicalJson, unsupportedPrecision } from './market_intelligence_capture.mjs';
import { timestamp as marketTimestamp, openTime } from '../dashboard/swing/policy-lab/runtime/v3-market.mjs';
import { adjustedLadder } from '../dashboard/swing/policy-lab/runtime/order-plans.mjs';
import { validateLadder } from '../dashboard/swing/policy-lab/capital-ladder.mjs';
import { POINT_A } from '../dashboard/swing/policy-lab/runtime/point-a.mjs';

const frozenAgent = Object.freeze({model:'gpt-6-luna',effort:'max'});
const timestamp = value => unsupportedPrecision(value) ? NaN : marketTimestamp(value);

const p = {
  ...POINT_A.policy,
  id: 'point-b-research',
  name: 'Point B',
  entryMode: 'restingLadder',
  maxHoldDays: 3,
  entryDip: 8,
  addStepPct: 0.5,
  weights: [35, 25, 10, 10, 10, 10, 0],
  targets: [7, 10, 13],
  restingDepth: 6,
};
const ticker = '010060';
// R4 reserves whole shares at submission. Later fills never use a future mark.
export const R4_SIZING = 'R4_MARKED_EQUITY_V1';

const POINT_B_POLICY_V1 = 'point-b-research-v1';
const POINT_B_POLICY_V2 = 'point-b-research-v2';
const POINT_B_POLICY_VERSIONS = [POINT_B_POLICY_V1, POINT_B_POLICY_V2];
const requireThat = (ok, status) => {
  if (!ok) throw Error(status);
};
// Explicit one-session capture. No broker, database, retry, or background job.
const iso = (ms) => new Date(ms).toISOString();
const sha = (body) => createHash('sha256').update(body).digest('hex');

function conflictingOrigin(input) {
  return input.synthetic || input.reconstructed || input.backfilled || input.fixture
    || (input.origin !== undefined && input.origin !== 'direct_capture')
    || ['sourceClass', 'mode'].some(name => input[name] !== undefined && input[name] !== 'observed');
}

function hasDirectObservedProvenance(input, date) {
  const snapshot = input?.snapshot;
  const packet = input?.packetRecord;
  if (!validateSnapshotV1(snapshot) || !validatePacketV1(packet, snapshot)
      || snapshot.tradeDate !== date || snapshot.source !== 'observed'
      || snapshot.origin !== 'direct_capture' || !snapshot.evidence.length
      || packet.sourceClass !== 'observed' || packet.asOf !== snapshot.asOf
      || packet.evidenceIds.length !== snapshot.evidence.length
      || !packet.evidenceIds.every((id, index) => id === snapshot.evidence[index].id)) return false;

  const snapshotAsOf = micros(snapshot.asOf);
  const generatedAt = micros(packet.generatedAt);
  return snapshotAsOf >= openTime(date, 480) * 1000
    && generatedAt < openTime(date, 530) * 1000
    && micros(snapshot.capturedAt) <= micros(snapshot.availableAt)
    && micros(snapshot.availableAt) <= snapshotAsOf
    && snapshot.evidence.every(item => micros(item.availableAt) <= snapshotAsOf)
    && generatedAt >= snapshotAsOf && generatedAt <= micros(input.asOf);
}

export async function capturePreopen(
  original,
  { clock = Date.now, transport = fetch, key, cutoff, policyVersion = POINT_B_POLICY_V1 } = {},
) {
  const {source, macro, company, snapshot, packetRecord, policyVersion: declared, providerOrigin, format} = original;
  const start = clock();
  const date = new Date(start + 9 * 3600000).toISOString().slice(0, 10);
  if (cutoff !== undefined) checkCutoff(cutoff, date, ticker, 'observed', start);
  if (!POINT_B_POLICY_VERSIONS.includes(policyVersion))
    return { date, status: 'UNSUPPORTED_POLICY_VERSION' };
  // V1 is retained only for explicit offline fixture transports.
  if ((declared !== undefined && declared !== policyVersion)
      || (policyVersion === POINT_B_POLICY_V1 && (transport === globalThis.fetch || cutoff !== undefined
        || providerOrigin !== undefined || format === 'point-b-capture-v2')))
    return { date, status: 'UNVERIFIED' };
  const observedInput = { source, asOf: cutoff?.asOf ?? iso(start), macro, company, snapshot, packetRecord };
  if (
    policyVersion === POINT_B_POLICY_V2 &&
    source === 'observed' &&
    (!hasDirectObservedProvenance(observedInput, date) || transport !== globalThis.fetch
      || (providerOrigin !== undefined && providerOrigin !== 'direct_provider')
      || conflictingOrigin(original)
      || !verifiedProjection(observedInput))
  )
    return { date, status: 'UNVERIFIED' };
  if (source !== 'observed' || !macro || !company) return { date, status: 'UNVERIFIED' };
  if (!key?.trim()) return { date, status: 'MISSING_KEY' };
  // Postgres exports use a space and +00. Only normalize explicit UTC offsets.
  const stamp = (value) =>
    typeof value === 'string'
      ? value.replace(/^(\d{4}-\d\d-\d\d) /, '$1T').replace(/([+-]\d\d)$/, '$1:00')
      : value;
  const packet = {
    source: policyVersion === POINT_B_POLICY_V2 ? 'observed' : 'legacy',
    format: policyVersion === POINT_B_POLICY_V2 ? 'point-b-capture-v2' : 'point-b-capture-v1',
    asOf: cutoff?.asOf ?? iso(start),
    ...(policyVersion === POINT_B_POLICY_V2
      ? { snapshot, packetRecord, policyVersion, providerOrigin: 'direct_provider' }
      : {}),
    macro: {
      report_date: macro.report_date,
      phase: macro.phase,
      reconstructed: macro.reconstructed,
      captured_at: stamp(macro.captured_at),
      available_at: stamp(macro.available_at),
      indicators: Array.isArray(macro.indicators)
        ? macro.indicators.filter((i) => i?.status === 'current')
        : [],
    },
    company: {
      ticker: company.ticker,
      report_date: company.report_date,
      phase: company.phase,
      reconstructed: company.reconstructed,
      collected_at: stamp(company.collected_at),
      ...(Object.hasOwn(company, 'available_at') ? { available_at: stamp(company.available_at) } : {}),
      sections: company.sections,
    },
  };
  if (policyVersion === POINT_B_POLICY_V2) {
    packet.macro = structuredClone(packet.macro);
    packet.company = structuredClone(packet.company);
  }
  const captureKey = policyVersion === POINT_B_POLICY_V2 ? key : 'offline-fixture';
  const result = await decide(date, packet, { transport, clock, key: captureKey, cutoff }, policyVersion);
  if (!result.plan) return { date, status: result.status };
  // Verify the persisted representation before accepting it.
  const persisted = JSON.parse(JSON.stringify(packet));
  if (policyVersion === POINT_B_POLICY_V2) persisted.snapshot = snapshot;
  const verified = await decide(date, persisted, undefined, policyVersion);
  return verified.plan ? { date, status: verified.status, packet } : { date, status: verified.status };
}

async function decide(date, input, capture, policyVersion = POINT_B_POLICY_V1) {
  let status = 'UNVERIFIED';
  try {
    const { macro: m, company: c, asOf } = input ?? {};
    if (!isAgentDay(date) || closures.includes(date) || !m || !c) return { date, status };
    const synthetic = input.source === 'synthetic';
    const legacy = policyVersion === POINT_B_POLICY_V1 && input.format === 'point-b-capture-v1';
    if (!synthetic && input.source !== 'observed' && !(legacy && input.source === 'legacy')) return { date, status };
    if (
      policyVersion === POINT_B_POLICY_V2 &&
      !synthetic &&
      (input.policyVersion !== POINT_B_POLICY_V2 ||
        input.providerOrigin !== 'direct_provider' ||
        !hasDirectObservedProvenance(input, date))
    )
      return { date, status: 'UNVERIFIED' };
    status = 'INVALID_TIME';
    const precise = policyVersion === POINT_B_POLICY_V2;
    const sourceTime = precise ? micros : value => timestamp(value) * 1000;
    const limit = sourceTime(asOf);
    const deadline = openTime(date, 530);
    const midnight = openTime(date, 0) * 1000;
    if (precise) requireThat(limit >= openTime(date, 480) * 1000, 'INVALID_TIME');
    const direct = precise && (!synthetic || capture?.paper === true);
    const evidenceCutoff = direct ? sourceTime(input.snapshot.asOf) : limit;
    const rawLimit = Math.min(evidenceCutoff, sourceTime(m.available_at));
    requireThat(
      [m, c].every((x) => x.phase === 'preopen' && x.report_date === date && !x.reconstructed) &&
        c.ticker === ticker &&
        !m.executive_summary &&
        midnight <= sourceTime(m.captured_at) &&
        sourceTime(m.captured_at) <= sourceTime(m.available_at) &&
        sourceTime(m.captured_at) <= evidenceCutoff && sourceTime(m.available_at) <= limit &&
        midnight <= sourceTime(c.collected_at) &&
        sourceTime(c.collected_at) <= evidenceCutoff &&
        (!Object.hasOwn(c, 'available_at') ||
          (sourceTime(c.collected_at) <= sourceTime(c.available_at) && sourceTime(c.available_at) <= limit)) &&
        limit < deadline * 1000 &&
        m.indicators.length &&
        m.indicators.every(
          (i) =>
            !i.reconstructed &&
            (!i.capturedAt || sourceTime(i.capturedAt) <= sourceTime(i.availableAt)) &&
            i.status === 'current' &&
            Number.isFinite(i.value) &&
            (direct && i.observedAt === null && i.observedPrecision === 'date' && isAgentDay(i.observationDate)
              || sourceTime(i.observedAt) <= sourceTime(i.availableAt)) &&
            sourceTime(i.availableAt) <= rawLimit &&
            (!i.lastUpdatedAt || sourceTime(i.lastUpdatedAt) <= sourceTime(i.availableAt)) &&
            (!i.publishedAt || sourceTime(i.publishedAt) <= sourceTime(i.availableAt)) &&
            (!i.observationDate || i.observationDate <= date),
        ) &&
        c.sections.length &&
        c.sections.every(
          (s) =>
            !s.reconstructed &&
            s.summary?.trim() &&
            (!s.availableAt || sourceTime(s.availableAt) <= sourceTime(c.collected_at)) &&
            (s.sources ?? []).every(
              (x) =>
                !x.reconstructed &&
                (!x.capturedAt || sourceTime(x.capturedAt) <= sourceTime(x.availableAt)) &&
                (!x.publishedAt || sourceTime(x.publishedAt) <= sourceTime(x.availableAt ?? c.collected_at)) &&
                (!x.lastUpdatedAt || sourceTime(x.lastUpdatedAt) <= sourceTime(x.availableAt ?? c.collected_at)) &&
                (!x.date || x.date <= date) &&
                (!x.availableAt || sourceTime(x.availableAt) <= sourceTime(c.collected_at)),
            ),
        ),
      'INVALID_TIME',
    );
    const rows = [];
    const store = async (table, q, opt) => {
      if (table === MACRO) return [m];
      if (table === REPORTS) return [c];
      requireThat(table === DECISIONS, 'INVALID_TABLE');
      if (opt) {
        const row = JSON.parse(opt.body);
        rows.push(row);
        return [row];
      }
      return rows.filter((r) => q.version === 'eq.' + r.version);
    };
    // Only the validated direct packet may supply receipt-bearing rows to the in-memory replay.
    if (direct) {
      status = 'UNVERIFIED';
      if (synthetic && !hasDirectObservedProvenance(input, date)) return { date, status };
      if (!verifiedProjection(input, !synthetic) || conflictingOrigin(input)) return {date, status};
      const refs = input.snapshot.evidence;
      const matches = (item, id) => refs.some(ref => ref.id === id && ref.sha256 === item.contentSha256
        && ref.availableAt === item.availableAt);
      if (!m.indicators.every(i => matches(i, i.evidenceId)) ||
          !c.sections.every(s => s.sources?.every(x => matches(x, x.id)))) return { date, status };
      store[verifiedRead] = true;
    }
    const cutoff = policyVersion === POINT_B_POLICY_V2
      ? capture?.cutoff ?? freezePointBCutoff(date, () => asOf) : undefined;
    let now = Math.ceil(limit / 1000), index = 0;
    async function fetcher(url, opts) {
      const stage = ['a1', 'l4'][index++];
      requireThat(stage && url === 'https://api.openai.com/v1/responses', 'INVALID_REQUEST');
      if (['point-b-capture-v1', 'point-b-capture-v2'].includes(input.format)) {
        const body = JSON.parse(opts.body);
        // The upstream default interprets WAIT as permission to trade.
        body.instructions = body.instructions
          .split('. ')
          .filter((sentence) => !sentence.includes('WAIT') && !sentence.includes('AVOID만'))
          .join('. ')
          .replaceAll('PointA', 'Point B');
        body.instructions +=
          ' Point B에서 ALLOW는 매수 허용, WAIT는 불확실하여 당일 신규 및 추가 매수 보류, AVOID는 중대한 하방 위험으로 매수 회피다.';
        if (stage === 'l4')
          body.instructions += ' 7차 비중은 반드시 0이다. A1의 WAIT 또는 AVOID를 해제하지 않는다.';
        opts = { ...opts, body: JSON.stringify(body) };
      }
      if (direct) requireThat(verifiedProjection(input, !synthetic), 'UNVERIFIED');
      if (capture && !capture.replay) {
        const sent = capture.clock();
        status = 'TIMEOUT';
        requireThat(sent >= now && sent < deadline, status);
        const signal = AbortSignal.timeout(Math.min(45000, deadline - sent));
        status = 'REQUEST_FAILED';
        try {
          const response = await capture.transport(url, { ...opts, signal, redirect: 'error' });
          requireThat(response.ok, status);
          status = 'INVALID_JSON';
          const data = await response.json();
          requireThat(data.status === 'completed', status);
          const text = data.output
            .flatMap((item) => item.content ?? [])
            .filter((item) => item.type === 'output_text')
            .map((item) => item.text)
            .join('');
          input[stage] = {
            sent: iso(sent),
            completed: iso(capture.clock()),
            requestSha256: sha(opts.body),
            responseSha256: sha(text),
            text,
          };
        } catch (error) {
          if (signal.aborted || error.name === 'TimeoutError') status = 'TIMEOUT';
          throw error;
        }
      }
      const packet = input[stage];
      status = 'MISSING_RESPONSE';
      requireThat(packet, status);
      const sent = timestamp(packet.sent),
        done = timestamp(packet.completed);
      status = 'INVALID_TIME';
      requireThat(sent >= now && done >= sent, status);
      status = 'TIMEOUT';
      requireThat(done - sent <= 45000 && done < deadline, status);
      now = done;
      status = 'INVALID_JSON';
      if (!synthetic || capture?.paper) {
        status = 'UNVERIFIED';
        requireThat(packet.requestSha256 === sha(opts.body), status);
        if (policyVersion === POINT_B_POLICY_V2 || input.format === 'point-b-capture-v1')
          requireThat(
            typeof packet.text === 'string' && packet.responseSha256 === sha(packet.text),
            status,
          );
      }
      status = 'INVALID_JSON';
      const obj = JSON.parse(packet.text);
      const body = JSON.parse(opts.body),
        schema = body.text.format.schema;
      requireThat(
        Object.keys(obj).length === schema.required.length &&
          schema.required.every((k) => Object.hasOwn(obj, k)) &&
          ['ALLOW', 'WAIT', 'AVOID'].includes(obj.action) &&
          Array.isArray(obj.evidence_ids) &&
          obj.evidence_ids.every((id) => typeof id === 'string'),
        status,
      );
      status = 'INVALID_OPINION';
      return Response.json({
        status: 'completed',
        output: [{ content: [{ type: 'output_text', text: packet.text }] }],
      });
    }
    const args = {
      date,
      ticker,
      mode: 'observed',
      key: capture?.key ?? 'offline-fixture',
      store,
      cutoff, clock: () => now,
      fetcher,
    };
    // Keep Point B's versioned research requests reproducible across dashboard edits.
    const a = await generateAgentDecision({...args, profile:frozenAgent});
    const plan = await generateOrderPlan({ ...args, policy: p });
    const op = plan.opinion;
    const adjustment = adjustedLadder(p, op);
    validateLadder({ ...p, ...adjustment });
    requireThat(adjustment.weights[6] === 0, 'INVALID_OPINION');
    // This research variant treats WAIT as a day-long hold on new buys.
    const action = [op.action, a.opinion.action];
    const result = action.includes('AVOID') ? 'AVOID' : action.includes('WAIT') ? 'WAIT' : 'ALLOW';
    return { date, synthetic, status: result, id: plan.version + ':' + date, ...adjustment, a, plan };
  } catch (e) {
    return { date, status: ['INVALID_TIME', 'INVALID_TABLE'].includes(e.message) ? e.message : status };
  }
}

const journal = 'prism_point_b_paper_journal';
const receipts = 'prism_point_b_paper_receipts';
const plans = 'prism_point_b_paper_plans';
const digest = value => sha(canonicalJson(value));

// One flat-session fixture only. No scheduler, environment key or fetch fallback.
export async function runLocalPointBPaper({enabled = false, root, date, clock, authorize, fixture, quote, cutoff} = {}) {
  if (enabled !== true) return {status: 'DISABLED'};
  requireThat(typeof root === 'string' && root.trim() && isAgentDay(date)
    && !closures.includes(date) && [1,2,3,4,5].includes(new Date(date).getUTCDay())
    && typeof clock === 'function' && typeof authorize === 'function'
    && typeof fixture === 'function' && fixture !== globalThis.fetch, 'PAPER_RUNTIME_REQUIRED');
  if (cutoff === undefined) cutoff = freezePointBCutoff(date, clock);
  checkCutoff(cutoff, date, ticker, 'observed', clock());
  const {asOf} = cutoff;
  const deadline = openTime(date, 530);
  let last = Math.ceil(cutoff.us / 1000);
  function wall() {
    const now = clock();
    requireThat(Number.isSafeInteger(now) && last <= now && now < deadline, 'PAPER_WINDOW_CLOSED');
    last = now;
    return now;
  }
  quote = structuredClone(quote);
  requireThat(quote?.type === 'point-b-preopen-quote-fixture-v1' && quote.ticker === ticker
    && quote.date === date && Number.isSafeInteger(quote.price) && quote.price > 0
    && Number.isSafeInteger(quote.priorCompleteClose) && quote.priorCompleteClose > 0
    && micros(quote.observedAt) >= openTime(date, 0) * 1000
    && micros(quote.observedAt) <= micros(quote.availableAt)
    && micros(quote.availableAt) <= cutoff.us, 'PREOPEN_QUOTE_REQUIRED');
  const id = ticker + ':' + date;
  const scope = Object.freeze({id, ticker, date, asOf, policyVersion: POINT_B_POLICY_V2,
    classification: 'synthetic', mode: 'paper', quoteSha256: digest(quote)});
  requireThat(await authorize(scope) === true, 'PAPER_NOT_AUTHORIZED');
  const {localRecordTransaction} = await import('./prism_local_store.mjs');
  async function intake(read) {
    const source = await exportObservedPreopen({localRead: operation => operation(read)}, {date, asOf});
    requireThat(source.status === 'ready' && source.macro.intakeId
      && source.macro.intakeId === source.company.intakeId, 'LOCAL_PUBLICATION_REQUIRED');
    return source;
  }
  // Commit the claim before dispatch. An ambiguous failure permanently consumes this session.
  const {source, claim} = await localRecordTransaction(root, async ({read, insert}) => {
    requireThat(!read(journal, {id: 'eq.' + id}).length, 'PAPER_ALREADY_CLAIMED');
    const source = await intake(read);
    const claim = {...scope, status: 'claimed', intakeId: source.macro.intakeId,
      snapshotId: source.snapshot.snapshotId, snapshotSha256: source.snapshot.contentSha256,
      packetId: source.packet.packetId, packetSha256: source.packet.contentSha256,
      sourceSha256: digest(source), claimedAt: iso(wall())};
    insert(journal, claim);
    return {source, claim};
  }, {beforeCommit: wall});

  const exchanges = [];
  async function transport(_url, {body, signal}) {
    const stage = ['a1', 'l4'][exchanges.length];
    const request = JSON.parse(body);
    const input = JSON.parse(request.input);
    requireThat(stage && input.ticker === ticker && input.date === date && input.asOf === asOf
      && request.model === frozenAgent.model && request.reasoning?.effort === frozenAgent.effort
      && request.text.format.name === (stage === 'a1' ? 'prism_agent_a1' : 'prism_agent_order_plan'),
      'PAPER_REQUEST_INVALID');
    const requestSha256 = sha(body);
    const requestId = digest({claim, stage, requestSha256, previous: exchanges[0]?.responseSha256 ?? null});
    wall();
    const envelope = Object.freeze({type: 'point-b-paper-request-v1', stage, requestId, requestSha256, body, scope});
    const reply = structuredClone(await fixture(envelope, signal));
    const receivedAt = iso(wall());
    requireThat(!signal.aborted && reply?.type === 'point-b-paper-response-v1'
      && reply.stage === stage && reply.requestId === requestId
      && typeof reply.receiptId === 'string' && /^[\w:-]{1,128}$/.test(reply.receiptId)
      && typeof reply.text === 'string' && reply.responseSha256 === sha(reply.text)
      && !exchanges.some(item => item.id === reply.receiptId), 'PAPER_RESPONSE_INVALID');
    exchanges.push({...envelope, id: reply.receiptId, responseType: reply.type,
      receivedAt, responseSha256: reply.responseSha256, text: reply.text});
    return Response.json({status: 'completed', output: [{content: [{type: 'output_text', text: reply.text}]}]});
  }
  const result = await paperDecision(source, cutoff, wall, transport);
  return localRecordTransaction(root, async ({read, insert, update}) => {
    requireThat(digest(read(journal, {id: 'eq.' + id})[0]) === digest(claim)
      && digest(await intake(read)) === claim.sourceSha256 && exchanges.length === 2, 'PAPER_SOURCE_CHANGED');
    for (const item of exchanges) {
      const record = result[item.stage];
      requireThat(record.requestSha256 === item.requestSha256 && record.responseSha256 === item.responseSha256
        && micros(record.sent) <= micros(item.receivedAt) && micros(item.receivedAt) <= micros(record.completed),
        'PAPER_LINK_INVALID');
      item.sent = record.sent;
      item.completed = record.completed;
      insert(receipts, item);
    }
    const createdAt = iso(wall());
    const anchor = quote.priorCompleteClose;
    const orders = result.status === 'ALLOW'
      ? restingOrders(date, anchor, anchor, result.entryDip, result.spacing, result.weights, 0) : [];
    const plan = orders.length ? {...scope, createdAt, orders, targets: result.targets} : null;
    const proof = {claim, quote, status: result.status, a1: digest(exchanges[0]), l4: digest(exchanges[1]),
      planSha256: plan && digest(plan)};
    const attestationSha256 = digest(proof);
    update(journal, {id, ...proof, attestationSha256});
    if (plan) insert(plans, {...plan, attestationSha256});
    return {status: result.status, id, attestationSha256, plan};
  }, {beforeCommit: wall});
}

// This path never emits an observed packet or writes the shared A1/L4 tables.
async function paperDecision(source, cutoff, clock, transport) {
  const input = {source: 'synthetic', format: 'point-b-capture-v2', asOf: cutoff.asOf,
    snapshot: source.snapshot, packetRecord: source.packet, macro: source.macro, company: source.company};
  const result = await decide(cutoff.date, input, {paper: true, clock, transport, cutoff}, POINT_B_POLICY_V2);
  requireThat(result.plan && result.synthetic, result.status);
  const {status, entryDip, spacing, weights, targets} = result;
  return {status, a1: input.a1, l4: input.l4, targets, entryDip, spacing, weights};
}

function restingOrders(date, anchor, ceiling, dip, step, weights, stage) {
  const orders = [];
  for (let i = stage; i < p.restingDepth; i++) {
    const limit = Math.floor((anchor * (1 - dip / 100) * (1 - step / 100) ** i) / 500) * 500;
    if (limit <= 0 || limit > ceiling) break;
    orders.push({date, stage: i + 1, limit, weight: weights[i], activeMinute: bounds(date).open});
  }
  return orders;
}

// KRX domestic stock tick bands. The legacy 500 KRW experiment remains the default.
// https://global.krx.co.kr/contents/GLB/06/0602/0602010201/GLB0602010201T3.jsp
export function researchLimit(price, up = false) {
  const tick = price < 2000 ? 1 : price < 5000 ? 5 : price < 20000 ? 10
    : price < 50000 ? 50 : price < 200000 ? 100 : price < 500000 ? 500 : 1000;
  const units = price / tick;
  // A binary floating-point artefact must not move an exact limit one tick.
  const almost = Math.abs(units - Math.round(units)) < 1e-10;
  return (almost ? Math.round(units) : up ? Math.ceil(units) : Math.floor(units)) * tick;
}

// continuousLast is close minus 11 minutes. Daily proxy paths have no minute clock.
export function holdExitWindow({ date, continuousLast, sessionStartMinute }, mode = 'forward', legacyEnd = continuousLast) {
  requireThat(['forward', 'legacy', 'comparison'].includes(mode), 'INVALID_HOLD_EXIT');
  const early = mode === 'comparison' || (mode === 'forward' && date >= '2026-12-23');
  if (!early || sessionStartMinute === 0) return [legacyEnd, legacyEnd];
  const end = continuousLast ?? legacyEnd;
  return [end - 9, end];
}

// The same Point B accounting applies on both sides. A missing decision never authorizes a buy.
function simulate(days, plans, stress, policyVersion = POINT_B_POLICY_V1, snapshot = null, paper = null) {
  const corrected = paper?.execution === 'krx-equities-v1';
  const below = price => corrected ? researchLimit(price - 1) : price - 500;
  const capital = POINT_A.initialCapital,
    slip = (stress ? 40 : p.slip) / 10000;
  const fee = p.fee / 10000,
    tax = p.tax / 10000,
    penetration = stress ? 0.997 : 0.999;
  const orders = [],
    events = [],
    signals = [], equity = [];
  let cash = capital,
    position = null,
    shares = 0,
    completed = 0,
    pendingStop = null;
  if (paper?.seed) {
    ({cash, shares, position} = structuredClone(paper.seed));
    if (position) position.day = -position.age;
  }
  let book;
  for (const [day, { date, priorCompleteClose, bars }] of days.entries()) {
    // The forward research engine owns its session bounds and permits a preopen empty tape.
    const session = bounds(date);
    const opening = snapshot ? 540 : session.open;
    const closing = snapshot ? Infinity : session.close;
    const end = corrected ? days[day].continuousLast : snapshot ? 919 : session.continuousLast;
    // Keep original Point B packet comparisons frozen. Only paper replay rolls forward.
    const [expiry, lastExit] = snapshot ? holdExitWindow(days[day], paper?.holdExit, end) : [end, end];
    if (corrected) {
      const last = bars.at(-1)?.minute;
      requireThat([919,979].includes(end) && (last === end ||
        (day === days.length - 1 && paper.partial && (!bars.length || last < end))), 'MISSING_FINAL_BAR');
    }
    const plan = plans?.get(date);
    const anchor = position?.anchor ?? priorCompleteClose;
    const pending = new Map();
    let targets = plan?.targets ?? p.targets;
    let exited = false;
    function submit(op, activeMinute, ceiling, replace = false) {
      if (replace) {
        for (const item of pending.values()) item.status = 'REPLACED';
        pending.clear();
      }
      if (exited || !anchor || position?.sold || ((plans || replace) && (op?.status !== 'ALLOW' || !ceiling))) return;
      const marked = paper?.sizing === R4_SIZING;
      const equity = cash + shares * ceiling;
      if (marked) requireThat(Number.isFinite(equity) && equity >= 0 && ceiling > 0, 'INVALID_R4_MARK');
      let available = cash;
      const dip = op?.entryDip ?? p.entryDip, step = op?.spacing ?? p.addStepPct;
      const weights = position?.weights ?? plan?.weights ?? p.weights;
      let previous = replace ? Math.min(ceiling, below(position?.lastLimit ?? Infinity)) : Infinity;
      for (let i = position?.stage ?? 0; i < p.restingDepth; i++) {
        const price = anchor * (1 - dip / 100) * (1 - step / 100) ** i;
        const capped = Math.min(price, previous);
        const limit = corrected ? researchLimit(capped) : Math.floor(capped / 500) * 500;
        if (limit <= 0 || (!replace && plans && limit > ceiling)) break;
        const order = { date, stage: i + 1, limit, weight: weights[i], activeMinute, status: 'EXPIRED' };
        if (marked) {
          const unit = limit * (1 + fee + slip);
          order.qty = Math.floor(Math.min(available, equity * weights[i] / 100) / unit);
          if (!order.qty) break;
          order.equity = equity;
          available -= unit * order.qty;
        }
        pending.set(i, order);
        orders.push(order);
        if (replace) previous = below(limit);
      }
    }
    submit(plan, paper ? days[day].sessionStartMinute : opening, priorCompleteClose);
    const amendments = paper?.changes?.get(date) ?? [];
    let cursor = 0;
    function apply(minute) {
      while (cursor < amendments.length && amendments[cursor].minute <= minute) {
        const change = amendments[cursor++];
        targets = change.targets ?? targets;
        if (change.replace !== false) submit(change, change.minute, change.ceiling, true);
      }
    }
    for (const b of bars) {
      if (b.minute < opening || b.minute > closing) continue;
      apply(b.minute);
      const liquid = Number.isFinite(b.volume) && b.volume > 0;
      const order = pending.get(position?.stage ?? 0);
      let bought = false;
      if (
        order &&
        (policyVersion === POINT_B_POLICY_V2 ? liquid : b.volume > 0) &&
        b.low <= order.limit * penetration
      ) {
        const budget = order.equity ?? position?.budget ?? Math.min(capital, cash);
        const qty = order.qty ?? Math.floor(
          Math.min(cash, (budget * order.weight) / 100) / (order.limit * (1 + fee + slip)),
        );
        if (qty > 0) {
          const price = Math.min(order.limit, b.open);
          position ??= {
            anchor,
            budget,
            day,
            stage: 0,
            sold: 0,
            avg: 0,
            weights: plan?.weights ?? p.weights,
          };
          position.avg = (position.avg * shares + qty * price) / (shares + qty);
          shares += qty;
          cash -= qty * price * (1 + fee + slip);
          position.stage++;
          if (paper) position.lastLimit = order.limit;
          bought = true;
          order.status = 'FILLED';
          pending.delete(order.stage - 1);
          events.push({ date, minute: b.minute, side: 'buy', price, qty, cash });
        }
      }
      if (!position) continue;
      function sell(qty, price, reason) {
        if (policyVersion === POINT_B_POLICY_V2) requireThat(liquid, 'INELIGIBLE_FILL_BAR');
        cash += qty * price * (1 - fee - tax - slip);
        shares -= qty;
        events.push({ date, minute: b.minute, side: 'sell', price, qty, cash, reason });
        for (const item of pending.values()) item.status = 'CANCELLED_EXIT';
        pending.clear();
        if (!shares) {
          exited = true;
          position = null;
          pendingStop = null;
          completed++;
        }
      }
      if (policyVersion === POINT_B_POLICY_V2 && pendingStop && liquid) {
        const price = Math.min(b.open, pendingStop.price);
        pendingStop.signal.status = 'FILLED';
        pendingStop.signal.fillMinute = b.minute;
        pendingStop.signal.fillPrice = price;
        sell(shares, price, 'STOP');
        continue;
      }
      const stop = position.avg * (1 - p.stop / 100);
      if (position.stage === 6 && b.low <= stop) {
        if (policyVersion === POINT_B_POLICY_V2 && !liquid) {
          if (!pendingStop) {
            const signal = {
              date,
              minute: b.minute,
              side: 'sell',
              reason: 'STOP',
              triggerPrice: stop,
              status: 'PENDING_VOLUME',
            };
            signals.push(signal);
            pendingStop = { price: stop, signal };
          }
          continue;
        }
        if (policyVersion === POINT_B_POLICY_V2) {
          const signal = {
            date,
            minute: b.minute,
            side: 'sell',
            reason: 'STOP',
            triggerPrice: stop,
            status: 'FILLED',
            fillMinute: b.minute,
            fillPrice: Math.min(b.open, stop),
          };
          signals.push(signal);
        }
        sell(shares, Math.min(b.open, stop), 'STOP');
        if (policyVersion === POINT_B_POLICY_V2) continue;
      } else if (!bought && (policyVersion === POINT_B_POLICY_V2 ? liquid : b.volume > 0)) {
        while (position && position.sold < 3) {
          const target = position.avg * (1 + targets[position.sold] / 100);
          const price = corrected ? researchLimit(target, true) : Math.ceil(target / 500) * 500;
          if (b.high * (1 - slip) < price) break;
          const qty = Math.ceil(shares / (3 - position.sold));
          position.sold++;
          sell(qty, price, 'TARGET');
        }
        if (position && b.minute >= expiry && b.minute <= lastExit && day - position.day + 1 >= p.maxHoldDays)
          sell(shares, b.close, 'TIME');
      }
    }
    if (paper) {
      apply(Infinity);
      book = {pending:[...pending.values()], targets, exited};
    }
    if (!snapshot) {
      const last = bars.at(-1);
      equity.push({date, minute:last.minute, cash, shares,
        liquidationValue:cash + shares * last.close * (1 - fee - tax - slip)});
    }
  }
  snapshot?.({cash, shares, position, ...(paper && {book})});
  const value = shares * (days.at(-1).bars.at(-1)?.close ?? days.at(-1).priorCompleteClose);
  const result = {
    orders,
    events,
    ...(!snapshot && {equity}),
    completed,
    net: 100 * ((cash + value * (1 - fee - tax - slip)) / capital - 1),
  };
  if (policyVersion === POINT_B_POLICY_V2 && signals.length) result.signals = signals;
  return result;
}

// Independent local paper experiments. These results must never enter compare().on.
export function researchReplay(days, plans, stress = false, paper = null) {
  let account;
  const result = simulate(days, plans, stress, POINT_B_POLICY_V2, state => {account = state;}, paper);
  return {...result, account, decisionEligible:false};
}

export const pointBPolicy = () => structuredClone(p);

export async function compare(
  days,
  packets = {},
  { stress = false, policyVersion: requestedPolicyVersion } = {},
) {
  const recordedVersions = [
    ...new Set(Object.values(packets).map((packet) => packet?.policyVersion).filter(Boolean)),
  ];
  const policyVersion = requestedPolicyVersion ?? recordedVersions[0] ?? POINT_B_POLICY_V1;
  requireThat(
    recordedVersions.length <= 1 &&
      recordedVersions.every((version) => version === policyVersion) &&
      POINT_B_POLICY_VERSIONS.includes(policyVersion),
    'INVALID_POLICY_VERSION',
  );
  requireThat(
    days.length > 0 &&
      days.every(
        (day, i) =>
          day.bars.length &&
          (!i || days[i - 1].date < day.date) &&
          day.bars.every((b, j) => !j || day.bars[j - 1].minute < b.minute),
      ),
    'INVALID_SESSIONS',
  );
  days = days.map(day => {
    const {open, close} = bounds(day.date);
    const bars = day.bars.filter(bar => Number.isInteger(bar.minute) && bar.minute >= open && bar.minute <= close);
    requireThat(bars.length && !closures.includes(day.date), 'INVALID_SESSIONS');
    return {...day,bars};
  });
  const audit = await Promise.all(
    days.map(({ date }) => decide(date, packets[date], undefined, policyVersion)),
  );
  const off = simulate(days, null, stress, POINT_B_POLICY_V1);
  const on = simulate(days, new Map(audit.map((row) => [row.date, row])), stress, policyVersion);
  const observed = audit.filter((row) => row.plan && !row.synthetic && policyVersion === POINT_B_POLICY_V2).length;
  const simulated = audit.filter((row) => row.plan && row.synthetic).length;
  const complete = observed === days.length;
  const coverage = {
    expected: days.length,
    observed,
    simulated,
    missing: days.length - observed - simulated,
    status: complete ? 'ON' : observed ? 'PARTIAL' : simulated ? 'SYNTHETIC' : 'UNVERIFIED',
  };
  return {
    audit,
    coverage,
    off,
    on: { ...on, equity: complete ? on.equity : null, net: complete ? on.net : null },
    difference: complete ? on.net - off.net : null,
  };
}

// Flat-session paper journal only. Rebuild both model requests offline before
// replaying orders. No cached decision is accepted merely on a matching date.
export async function replayPaperDay(read, day) {
  const {date,priorCompleteClose} = day;
  const id = ticker + ':' + date;
  const [entry] = read(journal,{id:'eq.'+id});
  if (!entry?.claim) return null;
  const {attestationSha256, id: rowId, ...proof} = entry;
  const {claim, quote, status} = proof;
  const {asOf} = claim;
  requireThat(rowId === id && claim.id === id && claim.classification === 'synthetic'
    && claim.mode === 'paper' && claim.policyVersion === POINT_B_POLICY_V2 && digest(proof) === attestationSha256
    && digest(quote) === claim.quoteSha256 && priorCompleteClose > 0 && priorCompleteClose === quote.priorCompleteClose
    && quote.ticker === ticker && quote.date === date && micros(quote.observedAt) <= micros(quote.availableAt)
    && micros(quote.availableAt) <= micros(asOf), 'PAPER_LINK_INVALID');
  const source = await exportObservedPreopen({localRead: operation => operation(read)}, {date, asOf});
  requireThat(source.status === 'ready' && digest(source) === claim.sourceSha256,'PAPER_SOURCE_CHANGED');
  const input = {source:'synthetic',format:'point-b-capture-v2',asOf,snapshot:source.snapshot,
    packetRecord:source.packet,macro:source.macro,company:source.company};
  for (const stage of ['a1','l4']) {
    const receipt = read(receipts,{stage:'eq.'+stage}).find(row => row.scope?.id === id && digest(row) === proof[stage]);
    requireThat(receipt && digest(receipt) === proof[stage] && sha(receipt.body) === receipt.requestSha256
      && sha(receipt.text) === receipt.responseSha256 && micros(receipt.sent) <= micros(receipt.receivedAt)
      && micros(receipt.receivedAt) <= micros(receipt.completed),'PAPER_LINK_INVALID');
    input[stage] = receipt;
  }
  const decision = await decide(date,input,{paper:true,replay:true},POINT_B_POLICY_V2);
  requireThat(decision.synthetic && decision.plan && decision.status === status,'PAPER_LINK_INVALID');
  const [saved] = read(plans,{id:'eq.'+id});
  const {attestationSha256:link,...plan} = saved ?? {};
  const orders = status === 'ALLOW' ? restingOrders(date,priorCompleteClose,priorCompleteClose,
    decision.entryDip,decision.spacing,decision.weights,0) : [];
  requireThat(orders.length ? link === attestationSha256 && digest(plan) === proof.planSha256
    && digest(plan.orders) === digest(orders) : !saved && proof.planSha256 === null,'PAPER_LINK_INVALID');
  const result = simulate([day],new Map([[date,decision]]),false,POINT_B_POLICY_V2);
  return {contractVersion:'point-b-paper-day-v1',ticker,date,asOf,classification:'synthetic',
    mode:'paper',status,orders:result.orders,fills:result.events,completed:result.completed,
    brokerOrdersSent:0,net:null,equity:null,onEligibility:'UNVERIFIED'};
}
