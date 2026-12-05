import {createHash} from 'node:crypto';
import {execFile, execFileSync} from 'node:child_process';
import {mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {parseArgs, promisify} from 'node:util';
import {SOURCE_ARMS} from '../dashboard/swing/policy-lab/v3-provider-study.mjs';
import {evidenceBundle, naverDaily, perplexity, providerCapture, PROFILES} from './swing-v3-market/providers.mjs';

const {values, positionals} = parseArgs({
  allowPositionals: true,
  options: {profile: {type: 'string'}, 'as-of': {type: 'string'}, base: {type: 'string'},
    naver: {type: 'boolean'}, kis: {type: 'boolean'}, cache: {type: 'string'}, 'import-kis': {type: 'string'}, 'import-naver': {type: 'string'},
    'import-gemini': {type: 'string'}, 'luna-log': {type: 'string'}, role: {type: 'string'}, trigger: {type: 'string'},
    'event-id': {type: 'string'}, memory: {type: 'boolean'}, 'source-arm': {type: 'string'}, 'archive-luna': {type: 'boolean'}, 'luna-rates': {type: 'string'}},
});
const [ticker] = positionals;
const profile = values.profile;
if (!['010060', '010120'].includes(ticker) || positionals.length !== 1
    || (profile && !PROFILES.includes(profile)) || (Boolean(values['as-of']) !== (profile === 'TIME_MACHINE'))
    || (values['luna-log'] && (!values.role || !values.trigger || !values['event-id']
      || !SOURCE_ARMS.slice(1).some(([id]) => id === values['source-arm'])
      || Boolean(values['archive-luna']) !== (values['source-arm'] === 'S06')))) {
  throw new Error('Usage: node tools/collect_swing_v3_market.mjs <ticker> [--naver] [--profile FAST|STANDARD|FINANCE|TIME_MACHINE] [--as-of ISO] [--base evidence.json] [--cache private-dir]');
}
const read = path => JSON.parse(readFileSync(path, 'utf8'));

async function cached(provider, identity, ttl, load) {
  if (!values.cache) return load();
  const id = createHash('sha256').update(JSON.stringify([1, provider, identity])).digest('hex');
  const path = join(values.cache, id + '.json');
  try {
    const saved = read(path);
    const age = Date.now() - Date.parse(saved.receipt.receivedAt);
    if (age >= 0 && age < ttl) return saved;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const fresh = await load();
  if (['OK', 'NO_EVIDENCE'].includes(fresh.receipt.status)) {
    mkdirSync(values.cache, {recursive: true, mode: 0o700});
    const work = mkdtempSync(join(values.cache, '.new-'));
    try {
      const staged = join(work, 'response.json');
      writeFileSync(staged, JSON.stringify(fresh), {mode: 0o600});
      renameSync(staged, path);
    } finally {
      rmSync(work, {recursive: true, force: true});
    }
  }
  return fresh;
}

const rates = values['luna-rates']?.split(',');
if (rates && (rates.length !== 4
    || !rates.every(rate => rate.trim() !== '' && Number.isFinite(Number(rate)) && Number(rate) > 0))) {
  throw new Error('Provide four positive Luna rates: input, cached input, output (USD per million), and KRW per USD.');
}
const captures = [];
for (const provider of ['KIS', 'NAVER', 'GEMINI']) {
  const file = values['import-' + provider.toLowerCase()];
  if (file) captures.push(providerCapture(provider, read(file)));
}
const operations = [];
if (values.kis) operations.push((async () => {
  const started = Date.now();
  try {
    if (!process.env.KIS_APP_KEY || !process.env.KIS_APP_SECRET) throw new Error('NOT_CONFIGURED');
    const {stdout} = await promisify(execFile)(process.env.PRISM_PYTHON || 'python3',
      ['-m', 'swing_insight.kis_index_v3'], {timeout: 55_000});
    return providerCapture('KIS', JSON.parse(stdout));
  } catch (error) {
    const receivedAt = new Date().toISOString();
    const configured = error.message !== 'NOT_CONFIGURED';
    return {rows: [], receipt: {id: 'KIS:' + receivedAt, provider: 'KIS', profile: 'MINUTE', receivedAt,
      status: configured ? 'FAILED' : 'NOT_CONFIGURED', latencyMs: configured ? Date.now() - started : null,
      costUsd: null}};
  }
})());
if (values.naver) operations.push(cached('NAVER', 'DAILY', 15 * 60_000, async () => {
  try {
    return await naverDaily();
  } catch {
    const receivedAt = new Date().toISOString();
    return {rows: [], receipt: {id: 'NAVER:' + receivedAt, provider: 'NAVER', profile: 'DAILY',
      receivedAt, status: 'FAILED', latencyMs: null, costUsd: null}};
  }
}));
if (profile) operations.push(cached('PERPLEXITY', [ticker, profile, values['as-of']],
  profile === 'TIME_MACHINE' ? Infinity : 5 * 60_000, async () => {
    const receipt = await perplexity({profile, ticker, asOf: values['as-of']}, {key: process.env.PERPLEXITY_API_KEY?.trim()});
    const rows = receipt.events;
    return {rows, receipt};
  }));
captures.push(...await Promise.all(operations));

const bundle = evidenceBundle(values.base ? read(values.base) : {}, captures);
if (values['luna-log'] && !process.env.OPENAI_API_KEY?.trim()) {
  bundle.lunaStatus = 'NOT_CONFIGURED';
} else if (values['luna-log']) {
  const temporary = mkdtempSync(join(tmpdir(), 'prism-luna-'));
  try {
    const evidencePath = join(temporary, 'evidence.json');
    const snapshotPath = join(temporary, 'snapshot.json');
    const arm = values['source-arm'];
    const sourceTags = SOURCE_ARMS.find(([id]) => id === arm)[2];
    const evaluationTime = values['archive-luna'] ? values['as-of'] : new Date().toISOString();
    if (!evaluationTime) throw new Error('보관 시황 판단에는 --as-of가 필요합니다.');
    const market = bundle.market.filter(row => sourceTags.includes(row.provider));
    writeFileSync(evidencePath, JSON.stringify({...bundle, market}), {mode: 0o600});
    const snapshot = execFileSync(process.execPath, ['tools/make_swing_v3_snapshot.mjs', evidencePath, ticker,
      evaluationTime, values.role, values.trigger, values['event-id'] + '-' + arm, values.memory ? 'memory' : 'rules']);
    writeFileSync(snapshotPath, snapshot, {mode: 0o600});
    const module = values['archive-luna'] ? 'swing_insight.agent_v3_archive' : 'swing_insight.agent_v3';
    const args = ['-m', module, snapshotPath, '--log', values['luna-log']];
    if (rates) args.push('--rates', ...rates);
    const response = JSON.parse(execFileSync(process.env.PRISM_PYTHON || 'python3', args,
      {stdio: ['ignore', 'pipe', 'pipe'], timeout: values['archive-luna'] ? 100_000 : 35_000}));
    if (response.id) {
      const providerDecisions = new Map((bundle.providerDecisions ?? []).map(row => [row.id, row]));
      providerDecisions.set(response.id, {...response, sourceArm: arm});
      bundle.providerDecisions = [...providerDecisions.values()];
      if (arm === 'S04') {
        const decisions = new Map((bundle.decisions ?? []).map(row => [row.id, row]));
        decisions.set(response.id, response);
        bundle.decisions = [...decisions.values()];
      }
    }
    bundle.lunaStatus = response.status ?? 'MISSING';
    if (response.failure) bundle.lunaFailure = response.failure;
  } catch {
    bundle.lunaStatus = 'COLLECTOR_ERROR';
  } finally {
    rmSync(temporary, {recursive: true, force: true});
  }
}
console.log(JSON.stringify(bundle));
