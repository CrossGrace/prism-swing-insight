// One disposable application store per invocation. Never open an inherited storage root.
import {mkdtempSync} from 'node:fs';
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
  return work;
}

if (import.meta.main) console.log(await createPreview());
