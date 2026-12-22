// Offline R4 comparison on an already inspected input. Never read archived ledgers.
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';
import { baseline, capital, ladder, R4, simulate } from './core.mjs';
import { researchLimit as grid } from '../../tools/point_b_agentic.mjs';
import { parity } from './reference.mjs';
import { summary } from './study.mjs';

export function quoteReplay(days, plans, options = {}) {
  const { spread = true, depth = true, wait = true } = options;
  const debit = 1.001, credit = 0.997;
  let wallet = capital, sh = 0, pos, highWater = capital, dd = 0;
  const events = [], curve = [], trades = [], opening = [];
  const equity = close => wallet + sh * close * credit;
  for (const [i, day] of days.entries()) {
    const { date, priorCompleteClose: prior, continuousLast: end } = day;
    const plan = plans[i];
    const start = equity(prior);
    let cash = Math.max(0, capital - sh * prior);
    let bids = [], offer, cursor = 0, reprice = true, finished = false, blocked = false;
    let instruction = { ...plan, ceiling: prior }, pending = [];
    const executions = events.length;
    function record(order, qty, amount, minute) {
      const { px: limit, stage, reason } = order;
      events.push({ date, minute, side: reason ? 'sell' : 'buy', stage, limit, qty, amount, reason });
      const delta = reason ? amount * credit : -amount * debit;
      cash += delta;
      wallet += delta;
      if (!reason) {
        pos ??= { day: i, anchor: prior, avg: 0, stage: 0, sold: 0, paid: 0, got: 0 };
        pos.avg = (pos.avg * sh + amount) / (sh + qty);
        sh += qty;
        pos.paid -= delta;
        pos.last = limit;
        pos.stage = stage;
      } else {
        sh -= qty;
        pos.got += delta;
        if (reason === 'TARGET') pos.sold = stage;
        if (!sh) {
          trades.push({ net: 100 * (pos.got / pos.paid - 1), reason });
          pos = null;
          finished = true;
        }
      }
    }

    for (const b of day.bars) {
      const { minute, close } = b;
      const ask = spread ? grid(close + 1, true) : close;
      const bid = spread ? grid(close - 1) : close;
      const valid = b.volume > 0 && grid(close) === close;
      let available = valid ? (depth ? b.volume : Infinity) : 0;
      let sellable = available;
      function takeBids(newlyPosted) {
        for (const order of bids) {
          if (!available || ask > order.px) break;
          // Submitting a later order also polls the book, but the executor
          // doesn't learn about those touches until the next observation.
          if (newlyPosted && order === bids.at(-1)) break;
          const qty = Math.min(order.qty, available);
          if (!qty) continue;
          order.qty -= qty;
          available -= qty;
          pending.push({ order, qty, amount: ask * qty });
        }
        bids = bids.filter(o => o.qty);
      }
      function crossOffer(defer = false) {
        if (!offer || !sellable || bid < offer.px) return;
        const qty = Math.min(sellable, offer.qty);
        if (defer) pending.push({ order: offer, qty, amount: qty * bid });
        else record(offer, qty, qty * bid, minute);
        sellable -= qty;
        offer.qty -= qty;
        if (!offer.qty) offer = null;
      }
      for (let pass = 0; pass < (minute === end ? 2 : 1); pass++) {
        takeBids(false);
        for (const item of pending) record(item.order, item.qty, item.amount, minute);
        pending = [];
        crossOffer();
        if (!valid) {
          if (bids.length) reprice = true;
          bids = [];
          continue;
        }
        blocked ||= equity(close) - start <= -capital * 0.05;
        if (pos) {
          const stop = pos.stage === 6 && close <= pos.avg * 0.95;
          const time = i - pos.day >= 2 && minute === end;
          if (stop || time) {
            if (offer?.reason === 'TARGET') offer = null;
            else if (!offer) offer = {
              stage: null, reason: stop ? 'STOP' : 'TIME', qty: sh,
              px: grid(Math.max(bid * 0.99, prior * 0.71)),
            };
          } else if (!offer && pos.sold < plan.targets.length) {
            const px = grid(pos.avg * (1 + plan.targets[pos.sold] / 100), true);
            if (close >= px) {
              offer = { stage: pos.sold + 1, reason: 'TARGET', px,
                qty: Math.ceil(sh / (plan.targets.length - pos.sold)) };
            }
          }
          // A buy cancellation after a sell submission polls this same quote.
          // The price can be set here even though the ledger confirms it later.
          if (!wait || bids.length) crossOffer(wait);
        }
        if (finished || blocked || offer || pending.length || pos?.sold) {
          bids = [];
          continue;
        }
        let cancelled = false;
        while (cursor < plan.changes.length && plan.changes[cursor].minute <= minute) {
          instruction = plan.changes[cursor++];
          cancelled ||= bids.length > 0;
          bids = [];
          reprice = true;
        }
        if (reprice && !cancelled) {
          reprice = false;
          if (instruction.status === 'ALLOW') {
            bids = ladder({ pos, prior, cash, sh, op: instruction, base: plan, replace: cursor > 0 })
              .map((o, j) => ({ ...o, stage: (pos?.stage ?? 0) + j + 1, reason: null }))
              .filter(o => o.px >= prior * 0.7 && o.px <= prior * 1.3);
          }
          if (minute === day.sessionStartMinute) opening.push({ date, orders: bids.map(o => [o.px, o.qty]) });
          takeBids(true);
        }
      }
      highWater = Math.max(highWater, equity(close));
      dd = Math.max(dd, 100 * (1 - equity(close) / highWater));
    }
    const fills = events.slice(executions);
    const qty = side => fills.filter(e => e.side === side).reduce((n, e) => n + e.qty, 0);
    curve.push({ date, equity: equity(day.bars.at(-1).close), buys: qty('buy'), sells: qty('sell'), shares: sh });
  }
  return { net: 100 * (curve.at(-1).equity / capital - 1), curve, trades, dd, events, opening, shares: sh };
}

function summarize(run) {
  const quantity = side => run.events.filter(e => e.side === side).reduce((s, e) => s + e.qty, 0);
  return { ...summary(run), fills: run.events.length, bought: quantity('buy'), sold: quantity('sell') };
}

// Only compare after both calculations. The practice tape is never a sizing or pricing input.
export function compare(run, observed) {
  assert.equal(observed.length, run.curve.length);
  const expected = [];
  let maxError = 0;
  for (const [i, row] of observed.entries()) {
    const day = run.curve[i];
    assert.equal(day.date, row.date);
    for (const k of ['buys', 'sells', 'shares']) assert.equal(day[k], row[k], row.date + ' ' + k);
    maxError = Math.max(maxError, Math.abs(day.equity - capital - row.pnl.total));
    assert(maxError < 1e-5, row.date + ' profit');
    assert(Array.isArray(row.fills), 'Require --full --trace');
    expected.push(...row.fills.map(e => ({ date: row.date, ...e })));
  }
  assert.equal(run.events.length, expected.length);
  for (const [i, e] of expected.entries()) assert.deepEqual(run.events[i], e);
  const orders = observed.filter(r => r.opening).map(r => ({
    date: r.date, orders: r.opening.buys.map(b => [b.limit, b.qty]),
  }));
  assert.deepEqual(run.opening, orders);
  return { days: observed.length, fills: expected.length, openingLadders: orders.length, maxDailyPnlErrorKRW: maxError };
}

export function sensitivity(days, plans) {
  const closes = days.map(d => ({ ...d, bars: d.bars.map(b => ({
    ...b, open: b.close, high: b.close, low: b.close,
  })) }));
  const fast = (tape, opts) => simulate(tape, plans, { trace: true, ...opts });
  const quote = opts => quoteReplay(days, plans, opts);
  const daily = { dailyCap: true }, priced = { ...daily, quotedCosts: true };
  const paired = [
    ['original', fast(days, {})],
    ['dailyCap', fast(days, daily)],
    ['feesTaxOnly', fast(days, priced)],
    ['closeOnly', fast(closes, priced)],
    ['restingOrders', quote({ spread: false, depth: false, wait: false })],
    ['confirmation', quote({ spread: false, depth: false })],
    ['oneTickEachSide', quote({ depth: false })],
    ['displayedVolume', quote({})],
  ];
  return paired.map(([step, run], i) => ({
    step, deltaPoints: i ? run.net - paired[i - 1][1].net : 0, ...summarize(run),
  }));
}

export function report(directory, trace) {
  const raw = readFileSync(join(directory, '010060.json'));
  assert.equal(createHash('sha256').update(raw).digest('hex'),
    '0e4a219a6e48e09173cd03bc9ff62803955a089a2c7226795e9968b67cf90b3c', 'REFERENCE_MISMATCH');
  const days = JSON.parse(raw);
  const plans = days.map(d => baseline(d, R4, true));
  const original = parity(days, plans);
  assert.equal(+original.net.toFixed(2), 44.88);
  const run = quoteReplay(days, plans);
  const breakdown = sensitivity(days, plans);
  const observed = JSON.parse(readFileSync(trace));
  for (const [i, d] of days.entries()) assert.equal(observed[i].bars, d.bars.length);
  const matched = compare(run, observed);
  assert.equal(+run.net.toFixed(2), 34.83);
  return {
    scope: 'OCI_R4_SEEN_SAMPLE', decisionEligible: false,
    start: days[0].date, end: days.at(-1).date, bars: days.reduce((n, d) => n + d.bars.length, 0),
    matched, breakdown,
  };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  console.log(JSON.stringify(report(...process.argv.slice(2)), null, 2));
}
