// WSL only. The launcher owns an inherited exclusive flock outside all checkouts.
import {randomUUID} from 'node:crypto';
import {Worker, isMainThread, parentPort, workerData} from 'node:worker_threads';
import {createServer, request} from 'node:http';
import {fstatSync, statSync, readFileSync, writeFileSync, renameSync, realpathSync} from 'node:fs';
import {once} from 'node:events';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {kstDate} from '../dashboard/swing/policy-lab/runtime/macro-context.mjs';
import {storageHome, releaseHome} from '../tools/local_storage_paths.mjs';
import {readActiveSha, writeActiveSha, readReleaseHead, prepareReleaseCandidate, verifyReleaseBranch,
  buildAndTestCandidate, preflightCandidate, freeLoopbackPort, startDashboard, waitForHealth, stopDashboard}
  from './local-release-manager.mjs';

const loopback = '127.0.0.1';
const log = (status, servingSha) => console.log(JSON.stringify({at:new Date().toISOString(), status, servingSha}));
export const nextMidnight = ms => Date.parse(kstDate(ms) + 'T00:00:00+09:00') + 86400000;

// Git and the build are synchronous. Keep them off the serving event loop.
export async function prepare({root, activeSha, live}, adapters = {}) {
  verifyReleaseBranch(live, activeSha);
  const head = adapters.head ?? readReleaseHead;
  const sha = head();
  if (sha === activeSha) return null;
  const candidate = prepareReleaseCandidate({root, sha, activeSha, branchCheckout:true, remoteUrl:adapters.remoteUrl});
  verifyReleaseBranch(candidate, sha);
  await (adapters.build ?? buildAndTestCandidate)(candidate, root);
  verifyReleaseBranch(candidate, sha);
  if (!await (adapters.health ?? preflightCandidate)(candidate, root) || head() !== sha) throw Error('rejected');
  verifyReleaseBranch(candidate, sha);
  return {sha, directory:candidate};
}

function prepared(data) {
  return new Promise((resolve,reject) => {
    const worker = new Worker(new URL(import.meta.url), {workerData:data});
    worker.once('message', result => result.ok ? resolve(result.value) : reject(Error('rejected')));
    worker.once('error', reject);
    worker.once('exit', () => reject(Error('worker_exit')));
  });
}

async function warm(version, root) {
  verifyReleaseBranch(version.directory, version.sha);
  const port = await freeLoopbackPort();
  const child = startDashboard(version.directory, port, storageHome(process.env.PRISM_STORAGE_ROOT,root));
  try {
    if (!await waitForHealth(child, port)) throw Error('health');
    verifyReleaseBranch(version.directory, version.sha);
    return {...version, port, child};
  } catch (error) {
    await stopDashboard(child);
    throw error;
  }
}

async function confirmServing(version) {
  const response = await fetch('http://127.0.0.1:8283/?health='+randomUUID(),
    {cache:'no-store', redirect:'error', signal:AbortSignal.timeout(5000)});
  if (!response.ok || response.headers.get('x-prism-serving-sha') !== version.sha
      || !response.headers.get('content-type')?.startsWith('text/html') || !(await response.text()).trim())
    throw Error('serving_check');
  const api = await fetch('http://127.0.0.1:8283/api/market-intelligence?ticker=010060&probe='+randomUUID(),
    {cache:'no-store', redirect:'error', signal:AbortSignal.timeout(5000)});
  if (!api.ok || api.headers.get('x-prism-serving-sha') !== version.sha
      || !Array.isArray((await api.json()).recentAvailability)) throw Error('api_check');
}

export async function refresh(state, {prepareNext=prepared, start=warm, stop=stopDashboard,
  commit=writeActiveSha, confirm=confirmServing}={}) {
  if (state.busy) return 'busy';
  state.busy = true;
  const prior = state.current;
  let next;
  try {
    const version = await prepareNext({root:state.root, activeSha:prior.sha, live:prior.directory});
    if (!version) return 'unchanged';
    next = await start(version, state.root);
    if (state.stopping || next.child.exitCode !== null || next.child.signalCode !== null) throw Error('activation');
    // Keep the durable pointer on the last confirmed version across a crash.
    state.current = next;
    await confirm(next);
    if (next.child.exitCode !== null || next.child.signalCode !== null) throw Error('activation');
    commit(state.root, next.sha);
    await stop(prior.child).catch(() => {});
    return 'activated';
  } catch {
    if (next && state.current === next) state.current = prior;
    if (next) await stop(next.child);
    return 'retained';
  } finally { state.busy = false; }
}

export function gateway(state) {
  return createServer((req, res) => {
    const target = state.current;
    if (target.child.exitCode !== null || target.child.signalCode !== null) return res.writeHead(503).end();
    const upstream = request({host:loopback, port:target.port, method:req.method, path:req.url,
      headers:req.headers, agent:false}, response => {
      res.writeHead(response.statusCode, {...response.headers, 'x-prism-serving-sha':target.sha,'cache-control':'no-store'});
      response.on('error', () => res.destroy());
      response.pipe(res);
    });
    upstream.on('error', () => res.headersSent ? res.destroy() : res.writeHead(502).end());
    req.once('aborted', () => upstream.destroy());
    req.pipe(upstream);
  });
}

async function main() {
  const env = process.env;
  const root = releaseHome(env.PRISM_LOCAL_RELEASE_HOME);
  const lock = fstatSync(Number(env.PRISM_MI_DEPLOY_FD)), home = statSync(root);
  if (env.PRISM_LOCAL_PORT !== '8283' || !lock.isDirectory() || lock.ino !== home.ino || lock.dev !== home.dev)
    throw Error('launcher_required');
  const sha = readActiveSha(root) ?? env.PRISM_MI_BOOTSTRAP;
  const directory = sha === env.PRISM_MI_BOOTSTRAP ? process.cwd() : path.join(root,'versions',sha);
  if (realpathSync(directory) !== directory) throw Error('redirect');
  const state = {root, current:await warm({sha,directory},root)};
  const server = gateway(state);
  const marker = path.join(root,'last-check-kst');
  let wake;
  function shutdown() { state.stopping = true; wake?.(); }
  process.on('SIGTERM',shutdown);
  process.on('SIGINT',shutdown);
  try {
    server.listen(8283,loopback);
    await once(server,'listening');
    await confirmServing(state.current);
    writeActiveSha(root,sha);
    log('serving',sha);
    let checked;
    try { checked = readFileSync(marker,'utf8'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    while (!state.stopping) {
      const date = kstDate(Date.now());
      if (checked !== date) {
        const status = await refresh(state);
        log(status,state.current.sha);
        const tmp = marker+'.'+randomUUID();
        writeFileSync(tmp,date,{flag:'wx',mode:0o600});
        renameSync(tmp,marker);
        checked = date;
      }
      if (state.current.child.exitCode !== null || state.current.child.signalCode !== null) throw Error('lost_dashboard');
      if (!state.stopping) await new Promise(resolve => {
        const timer = setTimeout(resolve,Math.min(30000,nextMidnight(Date.now())-Date.now()));
        wake = () => {clearTimeout(timer); resolve();};
      });
    }
  } finally {
    server.close();
    await stopDashboard(state.current.child);
  }
}

if (!isMainThread && workerData?.live) {
  try { parentPort.postMessage({ok:true,value:await prepare(workerData)}); }
  catch { parentPort.postMessage({ok:false}); }
} else if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(() => {log('service_failed',null);process.exitCode=1;});
}
