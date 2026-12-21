import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {test} from 'node:test';
import {acquireManagerLock, preflightCandidate, readActiveSha, runReleaseUpdate, verifyReleaseWorktree} from '../deploy/local-release-manager.mjs';
import {isAllowedRequestOrigin} from '../server/local-origin.mjs';

function git(args, capture = false) {
  const env = {};
  for (const key of ['PATH', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  env.GIT_CONFIG_NOSYSTEM = '1';
  env.GIT_CONFIG_GLOBAL = process.platform === 'win32' ? 'nul' : os.devNull;
  env.GIT_TERMINAL_PROMPT = '0';
  const result = spawnSync('git', args, {
    env, encoding: 'utf8', timeout: 30000, windowsHide: true,
    stdio: ['ignore', capture ? 'pipe' : 'ignore', 'ignore'],
  });
  if (result.error || result.status !== 0) throw new Error('synthetic_git_failed');
  return capture ? result.stdout.trim() : '';
}

test('promotes release SHA after checks, keeps active version on failure, and ignores other refs', async t => {
  const fixture = mkdtempSync(path.join(os.tmpdir(), 'prism-local-release-test-'));
  t.after(() => rmSync(fixture, {recursive: true, force: true}));

  const origin = path.join(fixture, 'origin.git');
  const work = path.join(fixture, 'work');
  const home = path.join(fixture, 'release-home');
  git(['init', '--bare', origin]);
  git(['init', work]);
  git(['-C', work, 'checkout', '-b', 'release']);
  git(['-C', work, 'config', 'user.name', 'PRISM local release test']);
  git(['-C', work, 'config', 'user.email', 'local-release-test@example.invalid']);
  git(['-C', work, 'remote', 'add', 'origin', origin]);

  const commitAndPush = (message, state, ref = 'refs/heads/release') => {
    writeFileSync(path.join(work, 'health.txt'), state + '\n', 'utf8');
    git(['-C', work, 'add', 'health.txt']);
    git(['-C', work, 'commit', '-m', message]);
    const sha = git(['-C', work, 'rev-parse', 'HEAD'], true).toLowerCase();
    git(['-C', work, 'push', 'origin', 'HEAD:' + ref]);
    return sha;
  };

  const firstSha = commitAndPush('synthetic healthy release', 'healthy');
  let servingSha = null;
  const adapters = {
    buildAndTest: async candidate => {
      assert.match(readFileSync(path.join(candidate, 'health.txt'), 'utf8').trim(), /^(healthy|unhealthy)$/);
    },
    preflight: async candidate => readFileSync(path.join(candidate, 'health.txt'), 'utf8').trim() === 'healthy',
    activate: async ({candidate}) => {
      const previous = servingSha;
      servingSha = path.basename(candidate);
      return async () => { servingSha = previous; };
    },
  };

  const {buildAndTest, preflight} = adapters;
  const inert = await runReleaseUpdate({root: home, remoteUrl: origin, adapters: {buildAndTest, preflight}});
  assert.deepEqual(inert, {status: 'rejected', reason: 'activation_required', activeSha: null});
  assert.equal(readActiveSha(home), null);

  const first = await runReleaseUpdate({root: home, remoteUrl: origin, adapters});
  assert.deepEqual(first, {status: 'promoted', sha: firstSha});
  assert.equal(readActiveSha(home), firstSha);
  assert.equal(servingSha, firstSha);
  const firstVersion = path.join(home, 'versions', firstSha);
  assert.equal(verifyReleaseWorktree(firstVersion, firstSha), true);
  const savedHealth = readFileSync(path.join(firstVersion, 'health.txt'), 'utf8');
  writeFileSync(path.join(firstVersion, 'health.txt'), 'tampered\n', 'utf8');
  assert.throws(() => verifyReleaseWorktree(firstVersion, firstSha), /candidate_worktree_dirty/);
  writeFileSync(path.join(firstVersion, 'health.txt'), savedHealth, 'utf8');
  assert.equal(verifyReleaseWorktree(firstVersion, firstSha), true);

  const duplicate = await runReleaseUpdate({root: home, remoteUrl: origin, adapters});
  assert.deepEqual(duplicate, {status: 'unchanged', sha: firstSha});

  git(['-C', work, 'checkout', '-b', 'preview-only']);
  const previewSha = commitAndPush('synthetic non-release ref', 'preview', 'refs/heads/preview-only');
  assert.match(previewSha, /^[a-f0-9]{40}$/);
  const previewIgnored = await runReleaseUpdate({root: home, remoteUrl: origin, adapters});
  assert.deepEqual(previewIgnored, {status: 'unchanged', sha: firstSha});
  git(['-C', work, 'checkout', 'release']);

  const failedSha = commitAndPush('synthetic unhealthy release', 'unhealthy');
  const failed = await runReleaseUpdate({root: home, remoteUrl: origin, adapters});
  assert.deepEqual(failed, {status: 'rejected', reason: 'preflight_failed', activeSha: firstSha});
  assert.notEqual(failedSha, firstSha);
  assert.equal(readActiveSha(home), firstSha);
  assert.equal(servingSha, firstSha);

  const nextSha = commitAndPush('synthetic recovered release', 'healthy');
  const promoted = await runReleaseUpdate({root: home, remoteUrl: origin, adapters});
  assert.deepEqual(promoted, {status: 'promoted', sha: nextSha});
  assert.equal(readActiveSha(home), nextSha);
  assert.equal(servingSha, nextSha);

  const lock = acquireManagerLock(home);
  assert.ok(lock);
  try {
    const blocked = await runReleaseUpdate({root: home, remoteUrl: origin, adapters});
    assert.deepEqual(blocked, {status: 'busy'});
  } finally {
    lock.release();
  }

  const unsupported = await runReleaseUpdate({root: home, remoteUrl: origin, ref: 'refs/pull/61/head', adapters});
  assert.deepEqual(unsupported, {status: 'blocked', reason: 'unsupported_release_ref'});
  assert.equal(readActiveSha(home), nextSha);
});

test('preflights the actual local dashboard with a loopback GET only', async t => {
  const temporary = mkdtempSync(path.join(os.tmpdir(), 'prism-local-preflight-test-'));
  t.after(() => rmSync(temporary, {recursive: true, force: true}));
  const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  assert.equal(await preflightCandidate(repository, temporary), true);
});


test('allows only loopback or one exact configured HTTPS origin for write requests', () => {
  const localOrigin = 'http://127.0.0.1:8283';
  const publicOrigin = 'https://prism.example.invalid';
  assert.equal(isAllowedRequestOrigin(localOrigin, localOrigin, publicOrigin), true);
  assert.equal(isAllowedRequestOrigin(publicOrigin, localOrigin, publicOrigin), true);
  assert.equal(isAllowedRequestOrigin('https://other.example.invalid', localOrigin, publicOrigin), false);
  assert.equal(isAllowedRequestOrigin('http://prism.example.invalid', localOrigin, publicOrigin), false);
  assert.equal(isAllowedRequestOrigin(publicOrigin, localOrigin, publicOrigin + '/other'), false);
  assert.equal(isAllowedRequestOrigin(undefined, localOrigin, publicOrigin), false);
});

test('archive pair reaches normal and midnight dashboard children only when explicit', async t => {
  const {startDashboard, workerEnvironment} = await import('../deploy/local-release-manager.mjs');
  const {mkdirSync} = await import('node:fs');
  const {once} = await import('node:events');
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mi-handoff-'));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  mkdirSync(path.join(dir, 'server/handlers'), {recursive:true});
  writeFileSync(path.join(dir, 'server/local-dashboard.mjs'), `
    const {PRISM_MI_PORT, PRISM_MI_LANE, PRISM_LOCAL_ATTEST, FRED_API_KEY} = process.env;
    const {writeFileSync} = await import('node:fs');
    writeFileSync('received.json', JSON.stringify([PRISM_MI_PORT, PRISM_MI_LANE, PRISM_LOCAL_ATTEST, FRED_API_KEY]));
  `);
  const pair = {PRISM_MI_PORT:'18785', PRISM_MI_LANE:'archive', FRED_API_KEY:'dummy'};
  const run = (env, attest = false) => startDashboard(dir, 18333, dir, attest, env);
  assert.throws(() => run(pair), /mi_reader_required/);
  writeFileSync(path.join(dir, 'server/handlers/mi-reader.mjs'), '');
  for (const bad of [{PRISM_MI_PORT:'18785'}, {PRISM_MI_LANE:'archive'},
    {...pair, PRISM_MI_LANE:'fixture'}, {...pair, PRISM_MI_LANE:''},
    ...['','0','01','18333','65536','1x','１２','12\n'].map(PRISM_MI_PORT => ({...pair, PRISM_MI_PORT}))])
    assert.throws(() => run(bad), /mi_archive_config/);
  for (const [env, attest] of [[{}, false], [pair, false], [pair, true]]) {
    const child = run(env, attest);
    assert.deepEqual(await once(child, 'exit'), [0, null]);
    const output = readFileSync(path.join(dir, 'received.json'), 'utf8');
    assert.deepEqual(JSON.parse(output), [env.PRISM_MI_PORT ?? null, env.PRISM_MI_LANE ?? null,
      attest ? '1' : null, null]);
  }
  const worker = workerEnvironment(dir, pair);
  assert.equal(worker.PRISM_MI_LANE, undefined);
  assert.equal(worker.PRISM_MI_PORT, undefined);
});
