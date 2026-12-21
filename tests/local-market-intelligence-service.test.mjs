import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {once} from 'node:events';
import {cpSync, mkdirSync, renameSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {test} from 'node:test';
import {LocalReleaseManager, freeLoopbackPort, writeActiveSha, workerEnvironment} from '../deploy/local-release-manager.mjs';

function git(args) {
  return execFileSync('git', args, {
    env: {PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: os.devNull, GIT_TERMINAL_PROMPT: '0'},
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 10000,
  }).trim();
}

test('active service starts one isolated worker, recovers exits and rolls back before rearming', {timeout: 25000}, async t => {
  const temporary = mkdtempSync(path.join(os.tmpdir(), 'prism-mi-supervisor-'));
  const root = path.join(temporary, 'release');
  const storageRoot = path.join(temporary, 'storage');
  const port = await freeLoopbackPort();
  const env = {PRISM_MI_DISPATCH_TOLERANCE_MS: '1000', OPENAI_API_KEY: 'excluded', NODE_OPTIONS: 'excluded', FRED_API_KEY: 'fixture',
    DART_API_KEY: 'fixture', DART_CORP_CODE_010060: '00000000', PERPLEXITY_API_KEY: 'fixture'};
  const manager = new LocalReleaseManager({root, storageRoot, port, env});
  t.after(async () => {
    await manager.stop();
    rmSync(temporary, {recursive: true, force: true});
  });
  const candidate = path.join(root, 'versions', 'candidate');
  mkdirSync(path.join(candidate, 'deploy'), {recursive: true});
  const source = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  for (const folder of ['server', 'dashboard/swing', 'tools']) {
    cpSync(path.join(source, folder), path.join(candidate, folder), {recursive: true,
      filter: file => !path.extname(file) || /\.(mjs|html)$/.test(file)
        || path.basename(file)==='decision-models.json'});
  }
  // The release fixture injects only the clock, exchange calendar and responses.
  cpSync(path.join(source, 'deploy/local-market-intelligence-worker.mjs'), path.join(candidate, 'deploy/worker.mjs'));
  writeFileSync(path.join(candidate, 'deploy/local-market-intelligence-worker.mjs'), `
    import {runWorker} from './worker.mjs';
    process.on('disconnect', () => process.exit(0));
    const status = await runWorker({
      once: true, report() {}, clock: () => new Date('2025-12-10T08:00:00.500+09:00'),
      sessions: () => [{date: '2025-12-10', marketOpen: '2025-12-10T09:00:00+09:00',
        usSession: '2025-12-09', usClose: '2025-12-09T21:00:00Z'}],
      fetcher: async url => Response.json(new URL(url).hostname === 'api.stlouisfed.org'
        ? {observations: [{date: '2025-12-09', value: '3'}]}
        : new URL(url).hostname === 'opendart.fss.or.kr' ? {status: '013'}
        : {results: [{title: 'OCI', url: 'https://example.invalid/'}]}),
    });
    process.send(status);
  `);
  git(['init', candidate]);
  git(['-C', candidate, 'add', '.']);
  git(['-C', candidate, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'fixture']);
  const sha = git(['-C', candidate, 'rev-parse', 'HEAD']);
  const directory = path.join(root, 'versions', sha);
  renameSync(candidate, directory);
  writeActiveSha(root, sha);
  await manager.reconcile();
  assert.ok(manager.child);
  assert.equal(manager.worker, null);
  env.PRISM_LOCAL_MI_ENABLED = '1';
  const isolated = workerEnvironment(storageRoot, env);
  assert.equal(isolated.OPENAI_API_KEY, undefined);
  assert.equal(isolated.NODE_OPTIONS, undefined);
  await manager.reconcile();
  const first = manager.worker;
  assert.equal((await once(first, 'message'))[0], 'published');
  await manager.reconcile();
  assert.equal(manager.worker, first);
  const response = await fetch('http://127.0.0.1:' + port + '/api/market-intelligence?ticker=010060&date=2025-12-10');
  const snapshot = await response.json();
  assert.equal(snapshot.report.sourceClass, 'observed');
  assert.equal(snapshot.macro.indicators.length, 9);
  first.kill();
  await once(first, 'close');
  await manager.reconcile();
  assert.equal((await once(manager.worker, 'message'))[0], 'already_run');
  const stopped = once(manager.worker, 'close');
  manager.child.kill();
  await stopped;
  await manager.reconcile();
  assert.equal((await once(manager.worker, 'message'))[0], 'already_run');
  assert.equal(await manager.activate({candidate: path.join(root, 'f'.repeat(40)), activeSha: sha}), false);
  assert.equal(manager.worker, null);
  assert.equal(manager.child.releaseSha, sha);
  await manager.reconcile();
  assert.equal((await once(manager.worker, 'message'))[0], 'already_run');
  const rollback = await manager.activate({candidate: directory, activeSha: sha});
  assert.equal(manager.worker, null);
  await rollback();
  await manager.reconcile();
  assert.equal((await once(manager.worker, 'message'))[0], 'already_run');
});
