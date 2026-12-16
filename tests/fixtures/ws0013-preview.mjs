// One disposable application store per invocation. Never open an inherited storage root.
import {mkdtempSync, writeFileSync} from 'node:fs';
import {closePrismLocalStores, localRecordTransaction} from '../../tools/prism_local_store.mjs';
import {createRun} from '../../server/handlers/simulation-runs.mjs';
import {POINT_A} from '../../dashboard/swing/policy-lab/runtime/point-a.mjs';

export async function createPreview() {
  const work = mkdtempSync('/tmp/prism-ws0013-');
  const mock = {stageMock: true, mockLabel: '[MOCK] WS0013 isolated preview'};
  const ticker = '010060', date = '2026-12-16', datasetId = 'ws0013-mock-candles';
  const bars = low => [['090000',100000,100000,low,100000,1000],
    ['090100',100000,120000,100000,110000,1000], ['151900',100000,100000,100000,100000,1000]];
  const dataset = {...mock, version: 1, ticker, validationStart: date,
    sessions: [['2026-12-15', bars(100000)], [date, bars(94000)]]};
  const replay = createRun(dataset, {
    policy: {...POINT_A.policy, entryMode: 'restingLadder', name: '[MOCK] WS0013 모의 재생'},
    scope: 'all', start: date, end: date, initialCapital: 10000000, datasetId,
  });
  try {
    await localRecordTransaction(work + '/dashboard', ({insert}) => {
      insert('prism_minute_datasets', {...mock, id: datasetId, ticker, dataset});
      insert('prism_simulation_runs', {...mock, id: '00130013-2026-1216-8013-000000000001',
        owner_id: 'local', created_at: date + 'T01:00:00Z',
        summary: {...replay.summary, ...mock}, result: {...replay.result, ...mock}});
    });
  } finally {
    closePrismLocalStores();
  }
  writeMarketFixture(work);
  return work;
}

// Deterministic mock weekdays, not exchange calendar evidence. Each day is a partial session.
function writeMarketFixture(work) {
  const clock = new Date(Date.now() + 9 * 3600000);
  const today = clock.toISOString().slice(0,10);
  const dates = [];
  while (dates.length < 24) {
    clock.setUTCDate(clock.getUTCDate() - 1);
    if (![0,6].includes(clock.getUTCDay())) dates.unshift(clock.toISOString().slice(0,10));
  }
  const reports = [], sessions = [];
  let close = 71000;
  for (const [i,day] of [...dates,today].entries()) {
    const captured_at = day + 'T00:00:00+09:00';
    const base = {report_date: day, captured_at, phase: 'reconstructed', provider: 'MOCK'};
    reports.push({...base, indicators: [{id: 'NASDAQCOM', source: 'FRED', observationDate: day,
      observedAt: captured_at, value: Math.round(15000 + 280*Math.sin(i/2) + 20*i)}],
      executive_summary: {items: [{text: '모의 시장 요약 ' + day}]}});
    reports.push({...base, ticker: '010060', sections: [{id: 'company', summary: '모의 기업 자료 ' + day,
      sources: [{url: 'https://example.invalid/', title: '모의 출처'}]}]});
    if (day === today) break;
    const bars = [];
    for (let m = 0; m < 100; m++) {
      const time = (m < 60 ? '09' : '10') + String(m % 60).padStart(2,'0') + '00';
      const open = close;
      close = 71000 + 100 * Math.round(14*Math.sin((i + m/100)*0.7) + 3*Math.sin(m/9) + 1.5*Math.cos(m/2) + i/2);
      bars.push([time,open,Math.max(open,close)+100,Math.min(open,close)-100,close,200+((m*173+i*31)%900)]);
    }
    sessions.push([day,bars]);
  }
  const job = {source: 'perplexity', target: 'SECTOR.solar', date: today};
  const body = {results: [{title: '모의 업종', snippet: '태양광 시험 자료', url: 'https://example.invalid/'}]};
  const sector = {max_requests: 1, budget: 1, costs: {perplexity: 1}, items: [{job, code: 200, body}]};
  const files = {daily: reports, bars: {ticker: '010060', version: 1, sessions}, sector};
  for (const [name, value] of Object.entries(files))
    writeFileSync(work + '/' + name, JSON.stringify(value), {flag:'wx',mode:0o600});
}
