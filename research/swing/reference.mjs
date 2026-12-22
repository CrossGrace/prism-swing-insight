import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { researchReplay, R4_SIZING } from '../../tools/point_b_agentic.mjs';
import { stats } from '../../tools/pointb_session.mjs';
import { R4, S1, baseline, simulate } from './core.mjs';

const pinned = {
  '010060': '0e4a219a6e48e09173cd03bc9ff62803955a089a2c7226795e9968b67cf90b3c',
  '005850': '39caa95ebe016862b4dc9f92a673a06bc0873ba67e873e763345e271e4c93146',
  '005930': 'a488cba37d14a81dabdb48e757e5d9a25b62326c5b4bb585b48bb04331895695',
};

export function parity(days, plans, holdExit = 'forward') {
  const result = simulate(days, plans, { trace: true, holdExit });
  const map = new Map(days.map(({ date }, i) => [date, plans[i]]));
  const changes = new Map([...map].map(([date, p]) => [date, p.changes]));
  const run = researchReplay(days, map, false, { execution: 'krx-equities-v1', sizing: R4_SIZING, changes, holdExit });
  const m = stats(days, run);
  const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-6, [a, b].join(' vs '));
  assert.equal(result.events.length, run.events.length);
  run.events.forEach(({ price, cash, ...e }, i) => {
    const { price: p, cash: c, ...x } = result.events[i];
    assert.deepEqual(x, e);
    near(price, p);
    near(cash, c);
  });
  near(result.dd, m.drawdown);
  near(result.net, m.net);
  assert.equal(result.trades.length, m.count);
  m.trades.forEach((t, i) => near(t.net, result.trades[i].net));
  const { trades, ...summary } = m;
  return { ...summary, days: days.length, fills: run.events.length };
}

export function verify(dir) {
  const summary = {},
    points = [];
  for (const [ticker, sha] of Object.entries(pinned)) {
    const raw = readFileSync(join(dir, ticker + '.json'));
    assert.equal(createHash('sha256').update(raw).digest('hex'), sha, 'Wrong reference input');
    const days = JSON.parse(raw);
    for (const [name, policy] of Object.entries({ R4, S1 })) {
      summary[ticker + name] = parity(
        days,
        days.map((d) => baseline(d, policy, true)),
        'legacy',
      );
    }
    for (const day of days)
      for (const s of day.signals) {
        if (s.status !== 'OK' || s.score === null) continue;
        const f = day.bars.find((b) => b.minute === s.at + 14);
        points.push({
          high: s.score >= 0.6,
          dip: s.drop >= 5,
          m15: f ? 100 * (f.close / s.close - 1) : null,
          close: 100 * (day.bars.at(-1).close / s.close - 1),
        });
      }
  }
  for (const [k, n, v] of [
    ['010060R4', 66, 44.88],
    ['005850R4', 66, -11.00],
    ['005930S1', 111, 13.02],
  ]) {
    assert.equal(summary[k].days, n);
    assert.equal(+summary[k].net.toFixed(2), v);
  }
  for (const [key, field, dip, expected] of [
    [
      'all',
      'm15',
      false,
      [
        [208, 35],
        [975, 44],
      ],
    ],
    [
      'dip',
      'm15',
      true,
      [
        [52, 31],
        [205, 41],
      ],
    ],
    [
      'close',
      'close',
      true,
      [
        [53, -0.41],
        [205, 0.26],
      ],
    ],
  ]) {
    const pair = [true, false].map((high) => {
      const x = points
        .filter((s) => s.high === high && (!dip || s.dip) && s[field] !== null)
        .map((s) => s[field]);
      const value =
        field === 'close'
          ? +(x.reduce((a, b) => a + b) / x.length).toFixed(2)
          : Math.round((100 * x.filter((v) => v > 0).length) / x.length);
      return [x.length, value];
    });
    assert.deepEqual(pair, expected);
    summary[key] = pair;
  }
  return summary;
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  console.log(verify(process.argv[2]));
