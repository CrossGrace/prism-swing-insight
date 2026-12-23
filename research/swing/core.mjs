// Offline port of the P6 simulator. Keep fills aligned with Point B v2.
import { holdExitWindow, researchLimit as limit } from '../../tools/point_b_agentic.mjs';
import { changes } from '../../tools/pointb_compare.mjs';
import { plan } from '../../tools/pointb_session.mjs';

export const R4 = { dip: 10, targets: [7, 9, 11], hour: 'pattern' };
export const S1 = { dip: 7, targets: [3, 5, 7], hour: 'rebound' };
export const capital = 1e7;
const weights = [10, 10, 10, 20, 20, 30, 0];
export function baseline(day, policy, reference = false) {
  const base = {
    status: 'ALLOW',
    entryDip: policy.dip,
    spacing: 0.75,
    targets: policy.targets,
    weights,
    changes: [],
  };
  if (!reference) return base;
  const a = day.answer;
  try {
    plan(a, ['PRICE']);
  } catch {
    return { ...base, status: 'INVALID' };
  }
  if (a.risk === 'HIGH' || a.action === 'AVOID') return { ...base, status: 'WAIT' };
  return { ...base, entryDip: policy.dip * a.entryFactor, changes: changes(day.signals, policy.hour) };
}

function tickPrice(px, steps) {
  const delta = Math.sign(steps);
  for (let n = 0; n < Math.abs(steps); n++) px = limit(px + delta, delta > 0);
  return px;
}

// Shared R4 limit construction. Execution in the quote experiment is independent.
export function ladder({ pos, prior, cash, sh, op, base, replace, maxWeight = Infinity, ticks = 0, buy = 1.003 }) {
  const orders = [];
  const anchor = pos?.anchor ?? prior,
    eq = cash + sh * op.ceiling;
  let cashLeft = Math.min(cash, (pos?.initial ?? eq) * maxWeight - (pos?.paid ?? 0));
  let prev = replace ? Math.min(op.ceiling, pos ? limit(pos.last - 1) : Infinity) : Infinity;
  for (let j = pos?.stage ?? 0; j < 6; j++) {
    const px = limit(Math.min(prev, anchor * (1 - op.entryDip / 100) * (1 - op.spacing / 100) ** j));
    if (px <= 0 || (!replace && px > op.ceiling)) break;
    const unit = tickPrice(px, ticks) * buy;
    const qty = Math.floor(Math.min(cashLeft, (eq * base.weights[j]) / 100) / unit);
    if (!qty) break;
    orders.push({ px, qty });
    cashLeft -= qty * unit;
    if (replace) prev = limit(px - 1);
  }
  return orders;
}

export function simulate(days, plans, options = {}) {
  const {
    cost = 1,
    ticks = 0,
    delay = 0,
    participation = 1,
    loss = null,
    maxWeight = Infinity,
    overnight = null,
    trail = false,
    trace = false,
    stopAfterSix = 5,
    emergencyStop = null,
  } = options;
  const buy = 1 + 0.003 * cost,
    exit = 1 - 0.005 * cost;
  // Diagnostics keep the original order sizing cost and account P&L independent.
  const debit = options.quotedCosts ? 1.001 : buy;
  const credit = options.quotedCosts ? 0.997 : exit;
  const trades = [],
    events = [],
    curve = [],
    opening = [];
  let cash = capital,
    sh = 0,
    pos,
    peak = capital,
    dd = 0,
    exposure = 0,
    count = 0,
    limited = 0;
  const mark = (px) => cash + sh * px * credit;
  for (const [i, day] of days.entries()) {
    const { date, bars, continuousLast: end, priorCompleteClose: prior } = day,
      base = plans[i];
    const [expiry, lastExit] = holdExitWindow(day, options.holdExit);
    const reserve = options.dailyCap ? cash - Math.max(0, capital - sh * prior) : 0;
    let orders = [],
      done = false,
      cursor = 0;
    const schedule = [{ ...base, minute: day.sessionStartMinute, ceiling: prior }, ...base.changes];
    if (base.randomMinute !== undefined) {
      schedule[0].status = pos ? 'ALLOW' : 'WAIT';
      schedule[0].entryDip = 0;
    }
    function submit(op, replace) {
      // V2 optional preopen veto and intraday signal affect new positions only.
      if (pos && op.firstOnly) return;
      orders = [];
      if (!pos && base.blockEntry) return;
      if (done || pos?.sold || pos?.trimmed || pos?.pending || op.status !== 'ALLOW') return;
      orders = ladder({
        pos, prior, cash: options.dailyCap ? Math.max(0, cash - reserve) : cash, sh, op, base, replace,
        maxWeight, ticks, buy,
      });
    }
    for (const b of bars) {
      const { minute, open, high, low, close, volume } = b;
      while (cursor < schedule.length && schedule[cursor].minute + delay <= minute) {
        submit(schedule[cursor], cursor > 0);
        cursor++;
      }
      // Random-time control, one preselected minute per selected trading day.
      if (!pos && !done && base.randomMinute === minute) {
        const qty = Math.floor((cash * 0.1) / (open * buy));
        if (qty) orders = [{ qty, px: open, market: true }];
      }
      if (trace && b === bars[0]) opening.push(orders.map(({ px, qty }) => [px, qty]));
      let budget = participation === 1 ? (volume > 0 ? Infinity : 0) : Math.floor(volume * participation);
      let changed = false;
      const buyOrder = orders[0];
      if (buyOrder && (buyOrder.market || low <= buyOrder.px * 0.999) && volume > 0) {
        const q = Math.min(buyOrder.qty, budget);
        if (q < buyOrder.qty) limited++;
        if (q) {
          orders.shift();
          const price = tickPrice(Math.min(open, buyOrder.px), ticks);
          pos ??= {
            anchor: prior,
            initial: cash,
            day: i,
            paid: 0,
            got: 0,
            avg: 0,
            stage: 0,
            sold: 0,
            peak: 0,
            best: null,
            worst: null,
          };
          pos.avg = (pos.avg * sh + price * q) / (sh + q);
          sh += q;
          pos.paid += q * price * debit;
          cash -= q * price * debit;
          pos.last = buyOrder.px;
          pos.stage++;
          if (buyOrder.market) {
            pos.anchor = open;
            submit({ ...base, status: 'ALLOW', entryDip: 0, ceiling: open }, true);
          }
          changed = true;
          budget -= q;
          if (trace) events.push({ date, minute, side: 'buy', price, qty: q, cash });
        }
      }
      function sell(want, px, reason) {
        orders = [];
        const qty = Math.min(want, budget);
        if (qty < want) limited++;
        pos.pending = qty < want ? { qty: want - qty, reason, px } : null;
        if (!qty) return;
        budget -= qty;
        const price = tickPrice(px, -ticks);
        cash += qty * price * credit;
        sh -= qty;
        pos.got += qty * price * credit;
        changed = true;
        if (trace) events.push({ date, minute, side: 'sell', price, qty, cash, reason });
        if (!sh) {
          trades.push({
            opened: days[pos.day].date,
            closed: date,
            reason,
            net: 100 * (pos.got / pos.paid - 1),
            pnl: pos.got - pos.paid,
            stage: pos.stage,
            best: pos.best,
            worst: pos.worst,
            frac: pos.paid / pos.initial,
          });
          pos = null;
          done = true;
        }
      }
      if (pos) {
        const expired = minute >= expiry && minute <= lastExit && i - pos.day >= 2;
        let stop = pos.stage === 6 ? pos.avg * (1 - stopAfterSix / 100) : 0;
        if (emergencyStop !== null) stop = Math.max(stop, pos.avg * (1 - emergencyStop / 100));
        if (loss !== null) stop = Math.max(stop, (pos.paid * (1 - loss) - pos.got) / (sh * credit));
        if (trail && pos.peak >= pos.avg * 1.07) stop = Math.max(stop, pos.peak * 0.97);
        if (pos.pending) {
          const { qty, reason, px } = pos.pending;
          if (reason !== 'TARGET') sell(qty, Math.min(open, px), reason);
          else if (low <= stop) sell(sh, Math.min(stop, open), 'STOP');
          else if (high * (1 - 0.002 * cost) >= px) sell(qty, px, reason);
          else if (expired) sell(sh, close, 'TIME');
        } else if (low <= stop) sell(sh, Math.min(stop, open), 'STOP');
        else if (!changed && volume > 0) {
          while (sh && !pos.pending && pos.sold < base.targets.length) {
            const px = limit(pos.avg * (1 + base.targets[pos.sold] / 100), true);
            if (high * (1 - 0.002 * cost) < px) break;
            const qty = Math.ceil(sh / (base.targets.length - pos.sold));
            pos.sold++;
            sell(qty, px, 'TARGET');
          }
          if (sh && !pos.pending && expired) sell(sh, close, 'TIME');
        }
        if (sh && !pos.pending && minute === end && overnight !== null) {
          const excess = sh - Math.floor((overnight * mark(close)) / close);
          if (excess > 0) {
            pos.trimmed = true;
            sell(excess, close, 'OVERNIGHT');
          }
        }
        if (sh && !changed) {
          pos.peak = Math.max(pos.peak, high);
          pos.best = Math.max(pos.best ?? -Infinity, 100 * ((pos.got + sh * high * credit) / pos.paid - 1));
          pos.worst = Math.min(pos.worst ?? Infinity, 100 * ((pos.got + sh * low * credit) / pos.paid - 1));
        }
      }
      const equity = mark(close);
      exposure += (sh * close) / equity;
      count++;
      peak = Math.max(peak, equity);
      dd = Math.max(dd, 100 * (1 - equity / peak));
    }
    curve.push({ date, equity: mark(bars.at(-1).close) });
  }
  return {
    net: 100 * (curve.at(-1).equity / capital - 1),
    dd,
    trades,
    events,
    curve,
    opening,
    shares: sh,
    exposure: exposure / count,
    limited,
  };
}
