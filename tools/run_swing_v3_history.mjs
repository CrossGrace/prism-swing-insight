import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {parseArgs} from 'node:util';
import {prepareReplay} from '../dashboard/swing/policy-lab/runtime/market.mjs';
import {marketTimeline, openTime, timestamp} from '../dashboard/swing/policy-lab/runtime/v3-market.mjs';
import {CADENCES, historicalMarket, historicalStudy, scheduleHistory, technicalHistory} from
  '../dashboard/swing/policy-lab/runtime/v3-history-study.mjs';
import {dedupeArchivedNews, historicalSeries, storeHistoricalRows} from './swing-v3-market/history.mjs';

const {positionals: [datasetFile, evidenceFile, ...extra], values} = parseArgs({
  allowPositionals: true,
  options: {cadence: {type: 'string', default: '30'}, 'collect-news': {type: 'boolean'}, cache: {type: 'string'},
    releases: {type: 'string'}, 'luna-log': {type: 'string'}, 'luna-rates': {type: 'string'},
    'max-operations': {type: 'string', default: '12'}, store: {type: 'boolean'}, 'write-evidence': {type: 'string'}},
});
if (!datasetFile || !evidenceFile || extra.length) throw new Error('Provide minute-data and evidence JSON files.');
const read = path => JSON.parse(readFileSync(path, 'utf8'));
const data = readFileSync(datasetFile);
if (data.length > 4_000_000) throw new Error('Dataset exceeds 4 MB.');
const source = JSON.parse(data);
let evidence = read(evidenceFile);
const {search, validation} = prepareReplay(source);
const cadence = Number(values.cadence);
const limit = Number(values['max-operations']);
const rates = values['luna-rates']?.split(',');
if (!CADENCES.includes(cadence) || !Number.isInteger(limit) || limit < 1 || limit > 60
    || rates && (rates.length !== 4 || !rates.every(rate => Number.isFinite(Number(rate)) && Number(rate) > 0))) {
  throw new Error('Check cadence, operation budget and Luna rates.');
}
if (values.releases) evidence.market = [...(evidence.market ?? []), ...historicalSeries(read(values.releases))];
let newsStatus = 'NOT_REQUESTED';
let lunaStatus = 'NOT_REQUESTED';
let providerOperations = 0;
let lunaOperations = 0;
const lunaFailures = {};
if (values['collect-news'] && !process.env.PERPLEXITY_API_KEY?.trim()) newsStatus = 'NOT_CONFIGURED';
if (values['luna-log'] && !process.env.OPENAI_API_KEY?.trim()) lunaStatus = 'NOT_CONFIGURED';
const directory = mkdtempSync(join(tmpdir(), 'prism-history-'));
try {
  if (values['collect-news'] && newsStatus !== 'NOT_CONFIGURED') {
    if (!values.cache) throw new Error('A persistent cache directory is required for historical news collection.');
    newsStatus = 'REQUESTED';
    const path = join(directory, 'evidence.json');
    const done = new Set((evidence.marketProviderReceipts ?? [])
      .filter(row => row.provider === 'TIME_MACHINE' && ['OK', 'NO_EVIDENCE'].includes(row.status)).map(row => row.cutoff));
    for (const {date, sessionStartMinute} of validation) {
      const asOf = new Date(openTime(date, sessionStartMinute)).toISOString();
      if (done.has(asOf)) continue;
      if (providerOperations >= limit) break;
      writeFileSync(path, JSON.stringify(evidence), {mode: 0o600});
      evidence = JSON.parse(execFileSync(process.execPath, ['tools/collect_swing_v3_market.mjs', source.ticker,
        '--profile', 'TIME_MACHINE', '--as-of', asOf, '--base', path, '--cache', values.cache],
      {maxBuffer: 20_000_000, timeout: 20_000}));
      providerOperations++;
      if (evidence.marketProviderReceipts.at(-1)?.status === 'FAILED') break;
    }
  }
  evidence.market = dedupeArchivedNews(evidence.market ?? []);
  if (values['luna-log'] && lunaStatus !== 'NOT_CONFIGURED') {
    lunaStatus = 'REQUESTED';
    const technical = technicalHistory([...search, ...validation], source.ticker);
    const sampleTechnical = marketTimeline(technical);
    const schedule = scheduleHistory(validation, cadence, at => sampleTechnical(at, source.ticker));
    const records = new Map((evidence.providerDecisions ?? []).map(row => [row.id, row]));
    const done = new Set([...records.values()].filter(row => row.status === 'OBSERVED')
      .map(row => [row.sourceArm, timestamp(row.asOf), row.role].join(':')));
    const arms = ['B03', 'B04', 'B05'].map(id => [id, marketTimeline(historicalMarket(evidence.market, technical, id))]);
    const snapshotPath = join(directory, 'snapshot.json');
    capture: for (const event of schedule) {
      for (const [id, snapshot] of arms) {
        const asOf = timestamp(event.asOf);
        if (done.has([id, asOf, event.role].join(':'))) continue;
        if (lunaOperations >= limit) break capture;
        const packed = {...snapshot(asOf, source.ticker), ...event, memories: []};
        if (id === 'B05' && !Object.values(packed.evidence).some(row => ['NEWS', 'DART', 'ECONOMIC_EVENT'].includes(row.series))) {
          // Compare the news arm across the same schedule, including times without released news.
          if (!evidence.market.some(row => row.provider === 'TIME_MACHINE')) continue;
        }
        if (!Object.keys(packed.evidence).length) continue;
        writeFileSync(snapshotPath, JSON.stringify(packed), {mode: 0o600});
        const args = ['-m', 'swing_insight.agent_v3_archive', snapshotPath, '--log', values['luna-log'], '--source-arm', id];
        if (rates) args.push('--rates', ...rates);
        const result = JSON.parse(execFileSync(process.env.PRISM_PYTHON || 'python3', args, {timeout: 100_000}));
        lunaOperations++;
        if (result.id) records.set(result.id, result);
        if (result.failure) lunaFailures[result.failure] = (lunaFailures[result.failure] ?? 0) + 1;
        if (result.status === 'DAILY_LIMIT' || result.failure === 'HTTP_401' || result.failure === 'HTTP_403'
            || result.failure === 'HTTP_404') {
          lunaStatus = result.failure ?? result.status;
          break capture;
        }
      }
    }
    evidence.providerDecisions = [...records.values()];
  }
  if (values['write-evidence']) {
    writeFileSync(values['write-evidence'], JSON.stringify(evidence), {mode: 0o600, flag: 'wx'});
  }
  const stored = values.store ? await storeHistoricalRows(evidence.market.filter(row =>
    row.historicalOnly === true || row.series.endsWith('_DAILY')),
  {url: process.env.SUPABASE_URL, key: process.env.SUPABASE_SECRET_KEY}) : null;
  const coverage = Object.fromEntries([...new Set(evidence.market.map(row => row.series))]
    .map(series => [series, evidence.market.filter(row => row.series === series).length]));
  const runs = CADENCES.map(interval => historicalStudy(source, evidence, interval));
  const ranked = runs.map(run => ({cadence: run.cadence,
    outcome: run.rows.find(row => row.id === 'B05')}))
    .filter(({outcome}) => Number.isFinite(outcome.afterLunaCostNet) && outcome.riskViolations === 0)
    .sort((a, b) => b.outcome.afterLunaCostNet - a.outcome.afterLunaCostNet || b.cadence - a.cadence);
  console.log(JSON.stringify({schema: 'prism-swing-v3-history', version: 1, ticker: source.ticker,
    recordedAt: new Date().toISOString(),
    datasetSha256: createHash('sha256').update(data).digest('hex'), newsStatus, lunaStatus, coverage, lunaOperations, lunaFailures, providerOperations, stored,
    bestObservedCadence: ranked.length === CADENCES.length ? ranked[0].cadence : null, comparison: runs.find(run => run.cadence === cadence),
    cadences: runs.map(({cadence: interval, rows}) => ({cadence: interval, rows: rows.map(({ledger, ...row}) => row)}))}));
} finally {
  rmSync(directory, {recursive: true, force: true});
}
