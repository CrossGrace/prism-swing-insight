// Match the exercise to its own source and to the fast simulator. Opening
// ladders are comparable only when both books start the day flat at equal cash.
import { researchLimit } from '../../tools/point_b_agentic.mjs';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { verify } from './reference.mjs';
import { simulate, baseline, R4, capital } from './core.mjs';

const [directory, practice] = process.argv.slice(2);
verify(directory);
const rows = JSON.parse(readFileSync(practice));
assert(rows.length);
const days = JSON.parse(readFileSync(join(directory, '010060.json')));
const start = days.findIndex((d) => d.date === rows[0].date);
assert(start >= 0);
const tape = days.slice(start, start + rows.length);
const plans = tape.map((d) => baseline(d, R4, true));
const fast = simulate(tape, plans, { trace: true });
let shares = 0,
  eligible = 0,
  matched = 0;
const delta = [];
for (const [i, r] of rows.entries()) {
  assert.equal(tape[i].date, r.date);
  assert.equal(tape[i].bars.length, r.bars);
  const opening = r.opening?.buys.map((b) => [b.limit, b.qty]);
  const expected = fast.opening[i];
  if (!shares && !rows[i - 1]?.shares && opening && (!i || fast.curve[i - 1].equity === capital)) {
    eligible++;
    assert.deepEqual(opening, expected);
  }
  if (opening && JSON.stringify(opening) === JSON.stringify(expected)) matched++;
  const events = fast.events.filter((e) => e.date === r.date);
  const qty = (side) => events.filter((e) => e.side === side).reduce((n, e) => n + e.qty, 0);
  const buys = qty('buy'),
    sells = qty('sell');
  shares += buys - sells;
  assert.equal(r.shares, (rows[i - 1]?.shares ?? 0) + r.buys - r.sells);
  if (shares !== r.shares || buys !== r.buys || sells !== r.sells) {
    delta.push({
      date: r.date,
      fast: { buys, sells, shares },
      practice: { buys: r.buys, sells: r.sells, shares: r.shares },
    });
  }
}
const last = rows.at(-1);
const sum = (k) => rows.reduce((s, r) => s + r[k], 0);
const net = (100 * last.pnl.total) / capital;
assert(eligible > 0);
console.log(
  JSON.stringify(
    {
      days: rows.length,
      bars: sum('bars'),
      offGridCloses: tape.flatMap((d) => d.bars).filter((b) => researchLimit(b.close) !== b.close).length,
      equalCashOpeningChecks: eligible,
      matchedOpening: matched,
      practice: { net, shares: last.shares, bought: sum('buys'), sold: sum('sells') },
      fast: {
        net: fast.net,
        shares: fast.shares,
        bought: fast.events.filter((e) => e.side === 'buy').reduce((n, e) => n + e.qty, 0),
      },
      fillParity: !delta.length && Math.abs(fast.net - net) < 1e-7,
      quantityMismatchDays: delta.length,
      delta,
    },
    null,
    2,
  ),
);
