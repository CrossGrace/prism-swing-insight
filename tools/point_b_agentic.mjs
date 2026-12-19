import { verifiedRead } from './market_intelligence_tables.mjs';
import { validatePacketV1, validateSnapshotV1 } from './market_intelligence_preopen.mjs';
import { isAgentDay } from '../dashboard/swing/policy-lab/runtime/agentic-decisions.mjs';
import { createHash } from 'node:crypto';
import { generateAgentDecision, DECISIONS } from './agent_daily_decisions.mjs';
import { generateOrderPlan } from './agent_order_plans.mjs';
import { MACRO, REPORTS } from './market_intelligence_store.mjs';
import { unsupportedPrecision } from './market_intelligence_capture.mjs';
import { timestamp as marketTimestamp, openTime } from '../dashboard/swing/policy-lab/runtime/v3-market.mjs';
import { adjustedLadder } from '../dashboard/swing/policy-lab/runtime/order-plans.mjs';
import { validateLadder } from '../dashboard/swing/policy-lab/capital-ladder.mjs';
import { POINT_A } from '../dashboard/swing/policy-lab/runtime/point-a.mjs';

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
const validSha256 = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const requireThat = (ok, status) => {
  if (!ok) throw Error(status);
};
// Explicit one-session capture. No broker, database, retry, or background job.
const iso = (ms) => new Date(ms).toISOString();
const sha = (body) => createHash('sha256').update(body).digest('hex');

function hasDirectObservedProvenance(input, date) {
  const snapshot = input?.snapshot;
  const packet = input?.packetRecord;
  if (
    snapshot?.contractVersion !== 'agentic-v1' ||
    snapshot.ticker !== ticker ||
    snapshot.tradeDate !== date ||
    snapshot.source !== 'observed' ||
    snapshot.origin !== 'direct_capture' ||
    !snapshot.snapshotId ||
    !validSha256(snapshot.contentSha256) ||
    !Array.isArray(snapshot.evidence) ||
    !snapshot.evidence.length ||
    packet?.contractVersion !== 'agentic-v1' ||
    packet.ticker !== ticker ||
    packet.tradeDate !== date ||
    packet.sourceClass !== 'observed' ||
    !packet.packetId ||
    !validSha256(packet.contentSha256) ||
    packet.snapshotId !== snapshot.snapshotId ||
    packet.snapshotSha256 !== snapshot.contentSha256 ||
    packet.asOf !== snapshot.asOf ||
    !Array.isArray(packet.evidenceIds) ||
    !packet.evidenceIds.length ||
    !packet.evidenceIds.every((id) => typeof id === 'string' && id.length > 0)
  )
    return false;

  const snapshotAsOf = timestamp(snapshot.asOf);
  const generatedAt = timestamp(packet.generatedAt);
  const inputAsOf = timestamp(input.asOf);
  return (
    Number.isFinite(snapshotAsOf) &&
    Number.isFinite(generatedAt) &&
    Number.isFinite(inputAsOf) &&
    snapshotAsOf >= openTime(date, 480) &&
    snapshotAsOf < openTime(date, 530) &&
    generatedAt < openTime(date, 530) &&
    Number.isFinite(timestamp(snapshot.capturedAt)) &&
    Number.isFinite(timestamp(snapshot.availableAt)) &&
    timestamp(snapshot.capturedAt) <= timestamp(snapshot.availableAt) &&
    timestamp(snapshot.availableAt) <= snapshotAsOf &&
    snapshotAsOf <= inputAsOf &&
    snapshot.evidence.every(
      (item) =>
        item &&
        typeof item.id === 'string' &&
        item.id.length > 0 &&
        validSha256(item.sha256) &&
        timestamp(item.availableAt) <= snapshotAsOf &&
        packet.evidenceIds.includes(item.id),
    ) &&
    generatedAt >= snapshotAsOf &&
    generatedAt <= inputAsOf
  );
}

export async function capturePreopen(
  { source, macro, company, snapshot, packetRecord },
  { clock = Date.now, transport = fetch, key, policyVersion = POINT_B_POLICY_V1 } = {},
) {
  const start = clock();
  const date = new Date(start + 9 * 3600000).toISOString().slice(0, 10);
  if (!POINT_B_POLICY_VERSIONS.includes(policyVersion))
    return { date, status: 'UNSUPPORTED_POLICY_VERSION' };
  const observedInput = { source, asOf: iso(start), macro, company, snapshot, packetRecord };
  if (
    policyVersion === POINT_B_POLICY_V2 &&
    source === 'observed' &&
    (!hasDirectObservedProvenance(observedInput, date) || transport !== globalThis.fetch)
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
    source: 'observed',
    format: policyVersion === POINT_B_POLICY_V2 ? 'point-b-capture-v2' : 'point-b-capture-v1',
    asOf: iso(start),
    ...(snapshot ? { snapshot } : {}),
    ...(packetRecord ? { packetRecord } : {}),
    ...(policyVersion === POINT_B_POLICY_V2
      ? { policyVersion, providerOrigin: 'direct_provider' }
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
  const result = await decide(date, packet, { transport, clock, key }, policyVersion);
  if (!result.plan) return { date, status: result.status };
  // Verify the persisted representation before accepting it.
  const verified = await decide(date, JSON.parse(JSON.stringify(packet)), undefined, policyVersion);
  return verified.plan ? { date, status: verified.status, packet } : { date, status: verified.status };
}

async function decide(date, input, capture, policyVersion = POINT_B_POLICY_V1) {
  let status = 'UNVERIFIED';
  try {
    const { macro: m, company: c, asOf } = input ?? {};
    if (!isAgentDay(date) || !m || !c) return { date, status };
    const synthetic = input.source === 'synthetic';
    if (!synthetic && input.source !== 'observed') return { date, status };
    if (
      policyVersion === POINT_B_POLICY_V2 &&
      !synthetic &&
      (input.policyVersion !== POINT_B_POLICY_V2 ||
        input.providerOrigin !== 'direct_provider' ||
        !hasDirectObservedProvenance(input, date))
    )
      return { date, status: 'UNVERIFIED' };
    status = 'INVALID_TIME';
    const start = timestamp(asOf),
      deadline = openTime(date, 530),
      midnight = openTime(date, 0);
    if (policyVersion === POINT_B_POLICY_V2)
      requireThat(start >= openTime(date, 480), 'INVALID_TIME');
    const direct = policyVersion === POINT_B_POLICY_V2 && !synthetic;
    const evidenceCutoff = direct ? timestamp(input.snapshot.asOf) : start;
    const rawLimit = Math.min(evidenceCutoff, timestamp(m.available_at));
    requireThat(
      [m, c].every((x) => x.phase === 'preopen' && x.report_date === date && !x.reconstructed) &&
        c.ticker === ticker &&
        !m.executive_summary &&
        midnight <= timestamp(m.captured_at) &&
        timestamp(m.captured_at) <= timestamp(m.available_at) &&
        timestamp(m.captured_at) <= evidenceCutoff && timestamp(m.available_at) <= start &&
        midnight <= timestamp(c.collected_at) &&
        timestamp(c.collected_at) <= evidenceCutoff &&
        (!Object.hasOwn(c, 'available_at') ||
          (timestamp(c.collected_at) <= timestamp(c.available_at) && timestamp(c.available_at) <= start)) &&
        start < deadline &&
        m.indicators.length &&
        m.indicators.every(
          (i) =>
            !i.reconstructed &&
            (!i.capturedAt || timestamp(i.capturedAt) <= timestamp(i.availableAt)) &&
            i.status === 'current' &&
            Number.isFinite(i.value) &&
            (direct && i.observedAt === null && i.observedPrecision === 'date' && isAgentDay(i.observationDate)
              || timestamp(i.observedAt) <= timestamp(i.availableAt)) &&
            timestamp(i.availableAt) <= rawLimit &&
            (!i.lastUpdatedAt || timestamp(i.lastUpdatedAt) <= timestamp(i.availableAt)) &&
            (!i.publishedAt || timestamp(i.publishedAt) <= timestamp(i.availableAt)) &&
            (!i.observationDate || i.observationDate <= date),
        ) &&
        c.sections.length &&
        c.sections.every(
          (s) =>
            !s.reconstructed &&
            s.summary?.trim() &&
            (!s.availableAt || timestamp(s.availableAt) <= timestamp(c.collected_at)) &&
            (s.sources ?? []).every(
              (x) =>
                !x.reconstructed &&
                (!x.capturedAt || timestamp(x.capturedAt) <= timestamp(x.availableAt)) &&
                (!x.publishedAt || timestamp(x.publishedAt) <= timestamp(x.availableAt ?? c.collected_at)) &&
                (!x.lastUpdatedAt || timestamp(x.lastUpdatedAt) <= timestamp(x.availableAt ?? c.collected_at)) &&
                (!x.date || x.date <= date) &&
                (!x.availableAt || timestamp(x.availableAt) <= timestamp(c.collected_at)),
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
    if (direct && validateSnapshotV1(input.snapshot) && validatePacketV1(input.packetRecord, input.snapshot)) {
      const refs = input.snapshot.evidence;
      const matches = (item, id) => refs.some(ref => ref.id === id && ref.sha256 === item.contentSha256
        && ref.availableAt === item.availableAt);
      if (m.indicators.every(i => matches(i, i.evidenceId)) &&
          c.sections.every(s => s.sources?.every(x => matches(x, x.id)))) store[verifiedRead] = true;
    }
    let now = start, index = 0;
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
      if (capture) {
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
      if (!synthetic) {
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
      clock: () => now,
      fetcher,
    };
    const a = await generateAgentDecision(args);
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
    signals = [];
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
    const end = corrected ? days[day].continuousLast : 919;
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
    submit(plan, paper ? days[day].sessionStartMinute : 540, priorCompleteClose);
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
      if (b.minute < 540) continue;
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
        if (position && b.minute === end && day - position.day + 1 >= p.maxHoldDays)
          sell(shares, b.close, 'TIME');
      }
    }
    if (paper) {
      apply(Infinity);
      book = {pending:[...pending.values()], targets, exited};
    }
  }
  snapshot?.({cash, shares, position, ...(paper && {book})});
  const value = shares * (days.at(-1).bars.at(-1)?.close ?? days.at(-1).priorCompleteClose);
  const result = {
    orders,
    events,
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
  const audit = await Promise.all(
    days.map(({ date }) => decide(date, packets[date], undefined, policyVersion)),
  );
  const off = simulate(days, null, stress, POINT_B_POLICY_V1);
  const on = simulate(days, new Map(audit.map((row) => [row.date, row])), stress, policyVersion);
  const observed = audit.filter((row) => row.plan && !row.synthetic).length;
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
    on: { ...on, net: complete ? on.net : null },
    difference: complete ? on.net - off.net : null,
  };
}
