import {releaseHome, storageHome} from '../tools/local_storage_paths.mjs';
import {spawn, spawnSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync} from 'node:fs';
import {createServer} from 'node:net';
import {get as httpGet} from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

export const RELEASE_REF = 'refs/heads/release';
export const REPOSITORY_URL = 'https://github.com/CrossGrace/prism-swing-insight.git';
export const DEFAULT_POLL_MS = 15 * 60 * 1000;
const SHA_RE = /^[a-f0-9]{40}$/i;
const MODULE_FILE = fileURLToPath(import.meta.url);

function gitEnv() {
  const env = {};
  for (const key of ['PATH', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'HOME', 'USERPROFILE']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  env.GIT_TERMINAL_PROMPT = '0';
  env.GIT_CONFIG_NOSYSTEM = '1';
  env.GIT_CONFIG_GLOBAL = process.platform === 'win32' ? 'nul' : os.devNull;
  return env;
}

function git(args, options = {}) {
  const env = gitEnv();
  if (options.github && process.env.PRISM_MI_GIT_ASKPASS) env.GIT_ASKPASS = process.env.PRISM_MI_GIT_ASKPASS;
  const result = spawnSync('git', ['-c', 'credential.helper=', '-c', 'http.followRedirects=false', ...args], {
    cwd: options.cwd, env, encoding: 'utf8',
    timeout: options.timeout ?? 120000, windowsHide: true,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  if (result.error || result.status !== 0) throw new Error('git_command_failed');
  return (result.stdout ?? '').trim();
}

export function readReleaseHead(remoteUrl = REPOSITORY_URL, ref = RELEASE_REF) {
  if (ref !== RELEASE_REF) throw new Error('unsupported_release_ref');
  const result = git(['ls-remote', '--exit-code', '--refs', remoteUrl, RELEASE_REF], {timeout: 30000, github: remoteUrl === REPOSITORY_URL});
  const entries = result.split(/\r?\n/).filter(Boolean);
  const match = entries.length === 1 && entries[0].match(/^([a-f0-9]{40})\s+refs\/heads\/release$/i);
  if (!match) throw new Error('release_sha_invalid');
  return match[1].toLowerCase();
}

function inside(parent, target) {
  const relative = path.relative(path.resolve(parent), path.resolve(target));
  return relative !== '' && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

function requireInside(parent, target, label) {
  if (!inside(parent, target)) throw new Error(label + '_outside_expected_root');
}

export function readActiveSha(root) {
  const file = path.join(root, 'active-sha');
  if (!existsSync(file)) return null;
  const value = readFileSync(file, 'utf8').trim();
  if (!SHA_RE.test(value)) throw new Error('active_sha_invalid');
  return value.toLowerCase();
}

export function writeActiveSha(root, sha) {
  if (sha !== null && !SHA_RE.test(sha)) throw new Error('active_sha_invalid');
  mkdirSync(root, {recursive: true});
  const file = path.join(root, 'active-sha');
  if (sha === null) {
    if (existsSync(file)) rmSync(file);
    return;
  }
  const temporary = file + '.' + process.pid + '.' + randomUUID() + '.tmp';
  writeFileSync(temporary, sha.toLowerCase() + '\n', {encoding: 'utf8', flag: 'wx'});
  renameSync(temporary, file);
}

function processAlive(pid) {
  if (!Number.isInteger(pid) || pid < 1) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return error?.code === 'EPERM'; }
}

export function acquireManagerLock(root) {
  mkdirSync(root, {recursive: true});
  const file = path.join(root, 'manager.lock');
  const token = randomUUID();
  const payload = JSON.stringify({pid: process.pid, token});
  try {
    writeFileSync(file, payload, {encoding: 'utf8', flag: 'wx'});
  } catch (error) {
    if (error?.code !== 'EEXIST') throw new Error('manager_lock_failed');
    let record = null;
    try { record = JSON.parse(readFileSync(file, 'utf8')); } catch {}
    if (processAlive(Number(record?.pid))) return null;
    try { rmSync(file); } catch { return null; }
    try { writeFileSync(file, payload, {encoding: 'utf8', flag: 'wx'}); } catch { return null; }
  }
  let released = false;
  return {
    release() {
      if (released) return;
      released = true;
      try {
        const record = JSON.parse(readFileSync(file, 'utf8'));
        if (record?.token === token) rmSync(file);
      } catch {}
    },
  };
}

function initializeCache(root, remoteUrl) {
  const cache = path.join(root, 'source-cache.git');
  mkdirSync(root, {recursive: true});
  if (!existsSync(cache)) {
    git(['init', '--bare', cache]);
    git(['--git-dir', cache, 'remote', 'add', 'origin', remoteUrl]);
  }
  if (git(['--git-dir', cache, 'remote', 'get-url', 'origin']) !== remoteUrl) {
    throw new Error('source_cache_remote_mismatch');
  }
  return cache;
}

function isAncestor(cache, olderSha, newerSha) {
  const result = spawnSync('git', ['-c', 'credential.helper=', '--git-dir', cache,
    'merge-base', '--is-ancestor', olderSha, newerSha], {
    env: gitEnv(), timeout: 30000, windowsHide: true,
    stdio: ['ignore', 'ignore', 'ignore'],
  });
  if (result.error || (result.status !== 0 && result.status !== 1)) throw new Error('ancestry_check_failed');
  return result.status === 0;
}

export function verifyReleaseWorktree(candidate, sha) {
  if (!SHA_RE.test(sha ?? '')) throw new Error('release_sha_invalid');
  const actual = git(['-C', candidate, 'rev-parse', 'HEAD']).toLowerCase();
  if (actual !== sha.toLowerCase()) throw new Error('candidate_sha_mismatch');
  const dirty = git(['-C', candidate, 'status', '--porcelain', '--untracked-files=all', '--ignored=matching']);
  if (dirty) throw new Error('candidate_worktree_dirty');
  return true;
}

export function prepareReleaseCandidate({branchCheckout = false, root, remoteUrl = REPOSITORY_URL, ref = RELEASE_REF, sha, activeSha = null}) {
  if (ref !== RELEASE_REF) throw new Error('unsupported_release_ref');
  if (!SHA_RE.test(sha ?? '')) throw new Error('release_sha_invalid');
  const cache = initializeCache(root, remoteUrl);
  const fetchRef = '+' + RELEASE_REF + ':refs/remotes/origin/release';
  git(['--git-dir', cache, 'fetch', '--no-tags', 'origin', fetchRef], {github: remoteUrl === REPOSITORY_URL});
  const fetchedSha = git(['--git-dir', cache, 'rev-parse', 'refs/remotes/origin/release']).toLowerCase();
  if (fetchedSha !== sha.toLowerCase()) throw new Error('release_ref_moved');
  if (activeSha && !isAncestor(cache, activeSha, sha)) throw new Error('release_not_fast_forward');

  const candidate = path.join(root, 'versions', sha.toLowerCase());
  mkdirSync(path.dirname(candidate), {recursive: true});
  if (!existsSync(candidate)) {
    if (branchCheckout) {
      git(['init', '--initial-branch=release', candidate]);
      git(['-C', candidate, 'fetch', '--no-tags', cache, 'refs/remotes/origin/release:refs/remotes/origin/release']);
      git(['-C', candidate, 'checkout', '-b', 'release', 'refs/remotes/origin/release']);
    } else git(['--git-dir', cache, 'worktree', 'add', '--detach', candidate, sha.toLowerCase()]);
  }
  verifyReleaseWorktree(candidate, sha);
  return candidate;
}
export function verifyReleaseBranch(directory, sha) {
  verifyReleaseWorktree(directory, sha);
  if (git(['-C', directory, 'symbolic-ref', 'HEAD']) !== RELEASE_REF
      || git(['-C', directory, 'rev-parse', 'refs/remotes/origin/release']) !== sha)
    throw new Error('release_branch_mismatch');
}

function safeEnvironment() {
  const env = {};
  for (const key of ['PATH', 'PATHEXT', 'SystemRoot', 'WINDIR', 'COMSPEC', 'TEMP', 'TMP',
    'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'APPDATA', 'LOCALAPPDATA']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  return env;
}

function runSilent(executable, args, cwd, env = safeEnvironment(), timeout = 120000) {
  const result = spawnSync(executable, args, {
    cwd, env, timeout, windowsHide: true, stdio: 'ignore',
  });
  if (result.error || result.status !== 0) throw new Error('candidate_check_failed');
}

function buildStaticSwing(candidate, root) {
  const source = path.join(candidate, 'dashboard', 'swing');
  const parent = path.join(root, 'build-checks');
  mkdirSync(parent, {recursive: true});
  const scratch = mkdtempSync(path.join(parent, 'swing-'));
  const output = path.join(scratch, 'swing-dashboard');
  try {
    cpSync(source, output, {recursive: true, errorOnExist: true});
    for (const relative of ['index.html', 'policy-lab/lab.mjs']) {
      const file = path.join(output, relative);
      if (!existsSync(file) || !statSync(file).isFile() || statSync(file).size === 0) {
        throw new Error('static_build_incomplete');
      }
    }
  } finally {
    requireInside(parent, scratch, 'build_output');
    rmSync(scratch, {recursive: true, force: true});
  }
}

export function buildAndTestCandidate(candidate, root) {
  runSilent(process.execPath, ['--check', 'server/local-dashboard.mjs'], candidate);
  runSilent(process.execPath, ['--check', 'deploy/local-release-manager.mjs'], candidate);
  buildStaticSwing(candidate, root);
  runSilent(process.execPath, ['--test', 'tests/local-release-manager.test.mjs'], candidate, safeEnvironment(), 120000);
}

export function freeLoopbackPort() {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', () => reject(new Error('health_port_unavailable')));
    probe.listen(0, '127.0.0.1', () => {
      const port = probe.address().port;
      probe.close(error => error ? reject(new Error('health_port_unavailable')) : resolve(port));
    });
  });
}

function archiveEnvironment(source, port) {
  if (!('PRISM_MI_PORT' in source || 'PRISM_MI_LANE' in source)) return {};
  const apiPort = source.PRISM_MI_PORT;
  if (source.PRISM_MI_LANE !== 'archive' || typeof apiPort !== 'string' ||
      !/^[1-9]\d{0,4}$/.test(apiPort) || Number(apiPort) > 65535 || apiPort === String(port))
    throw Error('mi_archive_config');
  return {PRISM_MI_PORT: apiPort, PRISM_MI_LANE: 'archive'};
}

function healthEnvironment(port, storageRoot, source) {
  const env = safeEnvironment();
  Object.assign(env, archiveEnvironment(source, port));
  env.PRISM_LOCAL_HOST = '127.0.0.1';
  env.PRISM_LOCAL_PORT = String(port);
  env.PRISM_STORAGE_ROOT = storageRoot;
  env.PRISM_LOCAL_CONTROL = 'stdio';
  if (process.env.PRISM_LOCAL_PUBLIC_ORIGIN) env.PRISM_LOCAL_PUBLIC_ORIGIN = process.env.PRISM_LOCAL_PUBLIC_ORIGIN;
  return env;
}

export function waitForHealth(child, port, timeoutMs = 10000) {
  return new Promise(resolve => {
    let settled = false;
    let ready = false;
    let startupOutput = '';
    let request = null;
    const readyLine = 'PRISM local dashboard: http://127.0.0.1:' + port;
    const finish = result => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child?.removeListener('exit', onExit);
      if (!result) {
        child?.stdout?.removeListener('data', onStdout);
        request?.destroy();
      }
      resolve(result);
    };
    const onExit = () => finish(false);
    const probe = () => {
      if (settled) return;
      if (!child || child.exitCode !== null) return finish(false);
      request = httpGet({host: '127.0.0.1', port, path: '/', method: 'GET', timeout: 1000}, response => {
        const ok = response.statusCode === 200;
        response.resume();
        if (ok && child.exitCode === null) return finish(true);
        setTimeout(probe, 200);
      });
      request.on('error', () => setTimeout(probe, 200));
      request.on('timeout', () => request.destroy());
    };
    const onStdout = chunk => {
      if (ready) return;
      startupOutput += chunk.toString('utf8');
      if (startupOutput.includes(readyLine)) {
        ready = true;
        startupOutput = '';
        probe();
      }
    };
    child?.once('exit', onExit);
    child?.stdout?.on('data', onStdout);
    const timer = setTimeout(() => finish(false), timeoutMs);
  });
}
export function startDashboard(candidate, port, storageRoot, attest = false, source = process.env) {
  const env = healthEnvironment(port, storageRoot, source);
  if (env.PRISM_MI_PORT && !statSync(path.join(candidate, 'server/handlers/mi-reader.mjs'),
    {throwIfNoEntry: false})?.isFile()) throw Error('mi_reader_required');
  if (attest) env.PRISM_LOCAL_ATTEST = '1';
  return spawn(process.execPath, ['server/local-dashboard.mjs'], {
    cwd: candidate, env, stdio: ['pipe', 'pipe', 'ignore', 'ipc'], windowsHide: true,
  });
}

export async function stopDashboard(child, timeoutMs = 7000) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return true;
  try { child.stdin?.write('shutdown\n'); } catch {}
  const exited = await new Promise(resolve => {
    let done = false;
    const finish = value => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      child.removeListener('exit', onExit);
      resolve(value);
    };
    const onExit = () => finish(true);
    child.once('exit', onExit);
    const timer = setTimeout(() => finish(false), timeoutMs);
  });
  if (exited) return true;
  try { child.kill(); } catch {}
  return false;
}

export async function preflightCandidate(candidate, root) {
  const parent = path.join(root, 'preflight');
  mkdirSync(parent, {recursive: true});
  const scratch = mkdtempSync(path.join(parent, 'candidate-'));
  let child = null;
  try {
    const port = await freeLoopbackPort();
    child = startDashboard(candidate, port, path.join(scratch, 'storage'));
    return await waitForHealth(child, port);
  } finally {
    await stopDashboard(child);
    requireInside(parent, scratch, 'preflight_data');
    rmSync(scratch, {recursive: true, force: true});
  }
}
export async function runReleaseUpdate({
  root, remoteUrl = REPOSITORY_URL, ref = RELEASE_REF, lockHeld = false, adapters = {},
} = {}) {
  if (ref !== RELEASE_REF) return {status: 'blocked', reason: 'unsupported_release_ref'};
  if (!root) throw new Error('release_home_required');
  const absoluteRoot = releaseHome(root);
  mkdirSync(absoluteRoot, {recursive: true});
  const lock = lockHeld ? null : acquireManagerLock(absoluteRoot);
  if (!lockHeld && !lock) return {status: 'busy'};
  try {
    const sha = await (adapters.readReleaseHead ?? readReleaseHead)(remoteUrl, ref);
    const activeSha = readActiveSha(absoluteRoot);
    if (activeSha === sha) return {status: 'unchanged', sha};

    const candidate = await (adapters.prepareCandidate ?? prepareReleaseCandidate)({
      root: absoluteRoot, remoteUrl, ref, sha, activeSha,
    });
    await (adapters.buildAndTest ?? buildAndTestCandidate)(candidate, absoluteRoot);
    verifyReleaseWorktree(candidate, sha);
    const healthy = await (adapters.preflight ?? preflightCandidate)(candidate, absoluteRoot);
    if (!healthy) return {status: 'rejected', reason: 'preflight_failed', activeSha};
    verifyReleaseWorktree(candidate, sha);

    const rollback = await (adapters.activate ?? (async () => async () => {}))({
      candidate, sha, activeSha, root: absoluteRoot,
    });
    if (rollback === false) return {status: 'rejected', reason: 'activation_failed', activeSha};
    try {
      writeActiveSha(absoluteRoot, sha);
    } catch {
      if (typeof rollback === 'function') await rollback();
      return {status: 'rejected', reason: 'state_write_failed', activeSha};
    }
    return {status: 'promoted', sha};
  } catch {
    let activeSha = null;
    try { activeSha = readActiveSha(absoluteRoot); } catch {}
    return {status: 'rejected', reason: 'candidate_failed', activeSha};
  } finally {
    lock?.release();
  }
}

export function workerEnvironment(storageRoot, source = process.env) {
  const env = {...safeEnvironment(), PRISM_STORAGE_ROOT: storageRoot};
  for (const name of ['PRISM_LOCAL_MI_ENABLED', 'PRISM_MI_DISPATCH_TOLERANCE_MS', 'PRISM_MI_PYTHON', 'FRED_API_KEY', 'DART_API_KEY',
    'DART_CORP_CODE_010060', 'PERPLEXITY_API_KEY']) {
    if (source[name]) env[name] = source[name];
  }
  return env;
}

function startWorker(directory, env) {
  return spawn(process.execPath, ['deploy/local-market-intelligence-worker.mjs'], {
    cwd: directory, env, windowsHide: true, stdio: ['ignore', 'inherit', 'ignore', 'ipc'],
  });
}

export class LocalReleaseManager {
  constructor({root, storageRoot, port, env = process.env}) {
    archiveEnvironment(env, port);
    this.env = env;
    this.worker = null;
    this.root = releaseHome(root);
    this.storageRoot = storageHome(storageRoot, this.root);
    this.port = port;
    this.child = null;
  }

  async startVersion(sha) {
    if (!SHA_RE.test(sha ?? '')) return null;
    const directory = path.join(this.root, 'versions', sha);
    if (!existsSync(directory)) return null;
    try { verifyReleaseWorktree(directory, sha); } catch { return null; }
    storageHome(this.storageRoot, this.root);
    storageHome(this.storageRoot, directory);
    const child = startDashboard(directory, this.port, this.storageRoot, false, this.env);
    if (!await waitForHealth(child, this.port)) {
      await stopDashboard(child);
      return null;
    }
    child.releaseSha = sha;
    child.once('exit', () => {
      if (this.child !== child) return;
      this.child = null;
      this.worker?.kill();
    });
    return child;
  }

  async reconcile() {
    const sha = readActiveSha(this.root);
    if (!sha) return;
    if (this.child && (this.child.exitCode !== null || this.child.signalCode !== null)) {
      await this.stopWorker();
      this.child = null;
    }
    if (!this.child) this.child = await this.startVersion(sha);
    if (this.env.PRISM_LOCAL_MI_ENABLED !== '1' || this.worker || this.child?.releaseSha !== sha
        || this.child.exitCode !== null || this.child.signalCode !== null) return;
    const directory = path.join(this.root, 'versions', sha);
    if (!existsSync(path.join(directory, 'deploy/local-market-intelligence-worker.mjs'))) return;
    try { verifyReleaseWorktree(directory, sha); } catch { return; }
    storageHome(this.storageRoot, directory);
    const worker = startWorker(directory, {...workerEnvironment(storageHome(this.storageRoot, this.root), this.env),
      PRISM_LOCAL_RELEASE_HOME: this.root});
    this.worker = worker;
    worker.once('error', () => process.stdout.write('{"event":"mi_worker_error"}\n'));
    worker.once('close', () => {
      if (this.worker === worker) this.worker = null;
    });
  }

  async stopWorker() {
    const worker = this.worker;
    if (!worker) return;
    await new Promise(resolve => {
      worker.once('close', resolve);
      worker.kill();
    });
  }

  async activate({candidate, activeSha}) {
    await this.stopWorker();
    const previous = this.child;
    if (previous && !await stopDashboard(previous)) {
      this.child = activeSha ? await this.startVersion(activeSha) : null;
      return false;
    }
    this.child = null;

    const next = await this.startVersion(path.basename(candidate));
    if (next) {
      this.child = next;
      return async () => {
        await stopDashboard(next);
        this.child = activeSha ? await this.startVersion(activeSha) : null;
      };
    }
    if (activeSha) this.child = await this.startVersion(activeSha);
    return false;
  }

  async stop() {
    await this.stopWorker();
    if (this.child) await stopDashboard(this.child);
    this.child = null;
  }
}

function defaultPaths() {
  const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  const prismHome = path.join(localAppData, 'PRISM');
  const root = releaseHome(process.env.PRISM_LOCAL_RELEASE_HOME ?? path.join(prismHome, 'release-deploy'));
  const storageRoot = storageHome(process.env.PRISM_STORAGE_ROOT ?? path.join(prismHome, 'data'), root);
  return {root, storageRoot};
}

function logResult(result) {
  const record = {event: 'release_poll_complete', status: result.status};
  if (result.sha && SHA_RE.test(result.sha)) record.sha = result.sha;
  if (result.reason) record.reason = result.reason;
  process.stdout.write(JSON.stringify(record) + '\n');
}

export async function main({readHead = readReleaseHead} = {}) {
  const {root, storageRoot} = defaultPaths();
  mkdirSync(root, {recursive: true});
  const lock = acquireManagerLock(root);
  if (!lock) {
    process.stdout.write('{"event":"manager_already_running"}\n');
    return;
  }
  const port = Number.parseInt(process.env.PRISM_LOCAL_PORT || '8283', 10);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    lock.release();
    process.stdout.write('{"event":"manager_stopped","reason":"port_invalid"}\n');
    process.exitCode = 2;
    return;
  }
  const manager = new LocalReleaseManager({root, storageRoot, port});
  let stopping = false;
  let wake;
  const requestStop = () => {
    stopping = true;
    manager.worker?.kill();
    wake?.();
  };
  process.on('SIGINT', requestStop);
  process.on('SIGTERM', requestStop);
  try {
    await manager.reconcile();
    while (!stopping) {
      const result = await runReleaseUpdate({
        root, remoteUrl: REPOSITORY_URL, ref: RELEASE_REF, lockHeld: true,
        adapters: {readReleaseHead: readHead, activate: args => manager.activate(args)},
      });
      logResult(result);
      // Only a committed active release may start intake, including after rollback.
      const nextPoll = Date.now() + DEFAULT_POLL_MS;
      while (!stopping && Date.now() < nextPoll) {
        await manager.reconcile();
        if (stopping) break;
        await new Promise(resolve => {
          const recoveryMs = manager.env.PRISM_LOCAL_MI_ENABLED === '1' ? 30_000 : DEFAULT_POLL_MS;
          const timer = setTimeout(resolve, Math.min(recoveryMs, nextPoll - Date.now()));
          wake = () => { clearTimeout(timer); resolve(); };
        });
        wake = null;
      }
    }
  } finally {
    await manager.stop();
    lock.release();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === MODULE_FILE) {
  main().catch(() => {
    process.stdout.write('{"event":"manager_stopped","reason":"unexpected_error"}\n');
    process.exitCode = 1;
  });
}