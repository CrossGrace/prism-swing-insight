import { createHash } from 'node:crypto';
import { generateAgentDecision, DECISIONS } from './agent_daily_decisions.mjs';
import { generateOrderPlan } from './agent_order_plans.mjs';
import { MACRO, REPORTS } from './market_intelligence_store.mjs';
import { timestamp, openTime } from '../dashboard/swing/policy-lab/runtime/v3-market.mjs';
import { adjustedLadder } from '../dashboard/swing/policy-lab/runtime/order-plans.mjs';
import { validateLadder } from '../dashboard/swing/policy-lab/capital-ladder.mjs';
import { POINT_A } from '../dashboard/swing/policy-lab/runtime/point-a.mjs';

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
const requireThat = (ok, status) => {
  if (!ok) throw Error(status);
};
// Offline replay only. Replies are raw JSON text from independently timestamped records.
async function decide(date, input) {
  let status = 'UNVERIFIED';
  try {
    const { macro: m, company: c, asOf, a1, l4 } = input ?? {};
    if (!m || !c) return { date, status };
    const synthetic = input.source === 'synthetic';
    if (!synthetic && input.source !== 'observed') return { date, status };
    status = 'INVALID_TIME';
    const start = timestamp(asOf),
      deadline = openTime(date, 530),
      midnight = openTime(date, 0);
    requireThat(
      [m, c].every((x) => x.phase === 'preopen' && x.report_date === date && !x.reconstructed) &&
        c.ticker === ticker &&
        !m.executive_summary &&
        midnight <= timestamp(m.captured_at) &&
        timestamp(m.captured_at) <= timestamp(m.available_at) &&
        timestamp(m.available_at) <= start &&
        midnight <= timestamp(c.collected_at) &&
        timestamp(c.collected_at) <= start &&
        start < deadline &&
        m.indicators.length &&
        m.indicators.every(
          (i) =>
            !i.reconstructed &&
            (!i.capturedAt || timestamp(i.capturedAt) <= timestamp(m.available_at)) &&
            i.status === 'current' &&
            Number.isFinite(i.value) &&
            timestamp(i.observedAt) <= timestamp(i.availableAt) &&
            timestamp(i.availableAt) <= timestamp(m.available_at) &&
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
                (!x.publishedAt || timestamp(x.publishedAt) <= timestamp(c.collected_at)) &&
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
    let now = start,
      index = 0;
    async function fetcher(_, opts) {
      const packet = [a1, l4][index++];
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
        requireThat(packet.requestSha256 === createHash('sha256').update(opts.body).digest('hex'), status);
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
    const args = { date, ticker, mode: 'observed', key: 'offline-fixture', store, clock: () => now, fetcher };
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

// The same Point B accounting applies on both sides. A missing decision never authorizes a buy.
function simulate(days, plans, stress) {
  const capital = POINT_A.initialCapital,
    slip = (stress ? 40 : p.slip) / 10000;
  const fee = p.fee / 10000,
    tax = p.tax / 10000,
    penetration = stress ? 0.997 : 0.999;
  const orders = [],
    events = [];
  let cash = capital,
    position = null,
    shares = 0,
    completed = 0;
  for (const [day, { date, priorCompleteClose, bars }] of days.entries()) {
    const plan = plans?.get(date);
    const anchor = position?.anchor ?? priorCompleteClose;
    const pending = new Map();
    if (anchor > 0 && !position?.sold && (!plans || (plan?.status === 'ALLOW' && priorCompleteClose > 0))) {
      const dip = plan?.entryDip ?? p.entryDip,
        step = plan?.spacing ?? p.addStepPct;
      const weights = position?.weights ?? plan?.weights ?? p.weights;
      for (let i = position?.stage ?? 0; i < p.restingDepth; i++) {
        const limit = Math.floor((anchor * (1 - dip / 100) * (1 - step / 100) ** i) / 500) * 500;
        if (limit <= 0 || (plans && limit > priorCompleteClose)) break;
        const order = { date, stage: i + 1, limit, weight: weights[i], activeMinute: 540, status: 'EXPIRED' };
        pending.set(i, order);
        orders.push(order);
      }
    }
    const targets = plan?.targets ?? p.targets;
    for (const b of bars) {
      if (b.minute < 540) continue;
      const order = pending.get(position?.stage ?? 0);
      let bought = false;
      if (order && b.volume > 0 && b.low <= order.limit * penetration) {
        const budget = position?.budget ?? Math.min(capital, cash);
        const qty = Math.floor(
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
          bought = true;
          order.status = 'FILLED';
          pending.delete(order.stage - 1);
          events.push({ date, minute: b.minute, side: 'buy', price, qty, cash });
        }
      }
      if (!position) continue;
      function sell(qty, price, reason) {
        cash += qty * price * (1 - fee - tax - slip);
        shares -= qty;
        events.push({ date, minute: b.minute, side: 'sell', price, qty, cash, reason });
        for (const item of pending.values()) item.status = 'CANCELLED_EXIT';
        pending.clear();
        if (!shares) {
          position = null;
          completed++;
        }
      }
      const stop = position.avg * (1 - p.stop / 100);
      if (position.stage === 6 && b.low <= stop) sell(shares, Math.min(b.open, stop), 'STOP');
      else if (!bought && b.volume > 0) {
        while (position && position.sold < 3) {
          const price = Math.ceil((position.avg * (1 + targets[position.sold] / 100)) / 500) * 500;
          if (b.high * (1 - slip) < price) break;
          const qty = Math.ceil(shares / (3 - position.sold));
          position.sold++;
          sell(qty, price, 'TARGET');
        }
        if (position && b.minute === 919 && day - position.day + 1 >= p.maxHoldDays)
          sell(shares, b.close, 'TIME');
      }
    }
  }
  const value = shares * days.at(-1).bars.at(-1).close;
  return { orders, events, completed, net: 100 * ((cash + value * (1 - fee - tax - slip)) / capital - 1) };
}

export async function compare(days, packets = {}, { stress = false } = {}) {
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
  const audit = await Promise.all(days.map(({ date }) => decide(date, packets[date])));
  const off = simulate(days, null, stress);
  const on = simulate(days, new Map(audit.map((row) => [row.date, row])), stress);
  const complete = audit.every((row) => row.plan && !row.synthetic);
  return {
    audit,
    off,
    on: { ...on, net: complete ? on.net : null },
    difference: complete ? on.net - off.net : null,
  };
}
