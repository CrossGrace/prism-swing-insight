import {execFileSync} from 'node:child_process';
import {createServer} from 'node:http';
import {readFile, stat} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {isAllowedRequestOrigin} from './local-origin.mjs';
import {closePrismLocalStores} from '../tools/prism_local_store.mjs';
import agentDecisions from './handlers/agent-decisions.mjs';
import agentMarketJournal from './handlers/agent-market-journal.mjs';
import agentOrderPlans from './handlers/agent-order-plans.mjs';
import agentOrderPlanJournal from './handlers/agent-order-plan-journal.mjs';
import agentPolicyReviews from './handlers/agent-policy-reviews.mjs';
import marketIntelligence from './handlers/market-intelligence.mjs';
import pointBReplay from './handlers/point-b-replay.mjs';
import minuteDataset from './handlers/minute-dataset.mjs';
import simulationRuns from './handlers/simulation-runs.mjs';
import {leftRows,registry,regularResults,watchRows,watchSnapshot} from './handlers/watch-summary.mjs';
import {guiSnapshot} from './handlers/gui-snapshot.mjs';
import {liveControl,canChange} from './handlers/live-policy.mjs';
import {NAMES,attachLive,calendarToday,decisionDays,liveRoot,otherRuns} from './handlers/live-run.mjs';
import {accountResponse} from './handlers/kis-account.mjs';
import {changeModel,modelSnapshot} from '../tools/decision_model.mjs';
import {paperState,changePaper,paperDecision,paperSummary} from './handlers/selected-paper.mjs';
import {pipelineSnapshot} from './handlers/pipelines.mjs';
import {symbolDays} from './handlers/symbol-days.mjs';
import {policyLab} from './handlers/policy-lab.mjs';
import {swingHealth} from './handlers/swing-health.mjs';
import {liveRecord,ranPolicies,symbolChart} from './handlers/symbol-chart.mjs';
import {attachBoard, studySession} from './handlers/oci-board.mjs';
import {recentFilings} from './handlers/company-filings.mjs';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const staticRoot = path.join(projectRoot, 'dashboard', 'swing');
const api = new Map([
  ['agent-decisions', agentDecisions], ['agent-market-journal', agentMarketJournal],
  ['agent-order-plans', agentOrderPlans], ['agent-order-plan-journal', agentOrderPlanJournal],
  ['agent-policy-reviews', agentPolicyReviews], ['market-intelligence', marketIntelligence],
  ['point-b-replay', pointBReplay],
  ['minute-dataset', minuteDataset], ['simulation-runs', simulationRuns], ['live-runs', simulationRuns],
]);
const mime = new Map([
  ['.css', 'text/css; charset=utf-8'], ['.html', 'text/html; charset=utf-8'],
  ['.js', 'text/javascript; charset=utf-8'], ['.mjs', 'text/javascript; charset=utf-8'],
  ['.json', 'application/json; charset=utf-8'], ['.svg', 'image/svg+xml'],
]);

function json(response, status, body) {
  response.writeHead(status, {'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store'});
  response.end(JSON.stringify(body));
}

async function bodyOf(request, limit = 6_000_000) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > limit) throw Object.assign(new Error('요청 본문이 너무 큽니다.'), {status: 413});
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function serveStatic(request, response, pathname) {
  const relative = pathname === '/' ? 'gui/index.html' : decodeURIComponent(pathname.replace(/^\/+/, ''));
  const target = path.resolve(staticRoot, relative);
  if (target !== staticRoot && !target.startsWith(staticRoot + path.sep)) return json(response, 404, {message: '파일을 찾을 수 없습니다.'});
  try {
    const info = await stat(target);
    if (!info.isFile()) return json(response, 404, {message: '파일을 찾을 수 없습니다.'});
    const content = await readFile(target);
    response.writeHead(200, {'content-type': mime.get(path.extname(target)) ?? 'application/octet-stream',
      'x-content-type-options': 'nosniff', 'cache-control': 'no-cache'});
    if (target === path.join(staticRoot, 'index.html')) {
      return response.end(content.toString().replace('<head>', '<head><meta name="prism-mi-reader" content="1">'));
    }
    response.end(content);
  } catch {
    json(response, 404, {message: '파일을 찾을 수 없습니다.'});
  }
}

export function createLocalDashboardServer() {
  const controls=process.env.PRISM_SWING_CONTROL ? liveControl(process.env.PRISM_SWING_CONTROL) : null;
  return createServer(async (incoming, outgoing) => {
    const host = incoming.headers.host ?? '127.0.0.1';
    let hostUrl;
    try { hostUrl = new URL('http://' + host); } catch { return json(outgoing, 400, {message: '요청 주소를 확인하세요.'}); }
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(hostUrl.hostname)) {
      return json(outgoing, 403, {message: '로컬 주소에서만 접근할 수 있습니다.'});
    }
    const url = new URL(incoming.url ?? '/', 'http://' + host);
    // Only the signed-in Tailscale gateway sends this header. The shared proxy and MCP never do.
    const owner = incoming.headers['x-prism-owner'] === '1';
    const trusted = owner || incoming.headers['sec-fetch-site'] === 'same-origin';
    if (url.pathname === '/api/gui/v1/decision-model') {
      const {PRISM_WATCH_ROOT:root,PRISM_PAPER_PYTHON:python}=process.env;
      if (!root || !python || incoming.url!==url.pathname || !canChange(incoming))
        return json(outgoing,403,{state:'disabled'});
      try {
        const saved=await changeModel(root,python,JSON.parse(await bodyOf(incoming,512)));
        return json(outgoing,200,saved);
      } catch { return json(outgoing,409,{state:'unsaved'}); }
    }
    if (url.pathname === '/api/gui/v1/paper-policy') {
      const python=process.env.PRISM_PAPER_PYTHON;
      if (!python || !process.env.PRISM_WATCH_ROOT || incoming.url!==url.pathname || !canChange(incoming))
        return json(outgoing,403,{state:'disabled'});
      try {
        await changePaper(process.env.PRISM_WATCH_ROOT,python,JSON.parse(await bodyOf(incoming,512)));
        return json(outgoing,200,{state:'saved'});
      } catch { return json(outgoing,409,{state:'unavailable'}); }
    }
    if (url.pathname === '/api/gui/v1/live-policy') {
      if (!controls || incoming.url!==url.pathname || !canChange(incoming)) return json(outgoing,403,{state:'disabled'});
      try {
        const change=JSON.parse(await bodyOf(incoming,1024));
        await controls.update(change);
        return json(outgoing,200,{state:'saved'});
      } catch (err) {
        return json(outgoing,err.message==='conflict'?409:422,{state:'unsaved'});
      }
    }
    if (url.pathname === '/api/gui/v1/watchlist') {
      if (incoming.method !== 'GET') return json(outgoing,405,{state:'read-only'});
      if (incoming.url !== url.pathname) return json(outgoing,400,{state:'invalid'});
      try {
        const items=await registry(process.env.PRISM_WATCH_ROOT);
        return json(outgoing,200,{items,left:leftRows(process.env.PRISM_WATCH_ROOT)});
      } catch { return json(outgoing,503,{state:'unavailable'}); }
    }
    if (url.pathname === '/api/gui/v1/pipelines') {
      if (incoming.method !== 'GET') return json(outgoing,405,{state:'read-only'});
      if (incoming.url !== url.pathname) return json(outgoing,400,{state:'invalid'});
      const root = process.env.PRISM_PIPELINE_ROOT;
      if (root && path.isAbsolute(root)) {
        try { return json(outgoing,200,await pipelineSnapshot(root)); }
        catch { return json(outgoing,503,{state:'unavailable'}); }
      }
      return json(outgoing,503,{state:'disabled'});
    }
    if (['/api/gui/v1/symbol-days','/api/gui/v1/symbol-chart','/api/gui/v1/policy-lab'].includes(url.pathname)) {
      if (incoming.method !== 'GET') return json(outgoing,405,{state:'read-only'});
      try {
        const root=process.env.PRISM_WATCH_ROOT;
        const {status,body}=await (url.pathname.endsWith('days')?symbolDays(root,url.searchParams):
          url.pathname.endsWith('lab')?policyLab(root,url.searchParams):symbolChart(root,url.searchParams,{trusted}));
        return json(outgoing,status,body);
      } catch { return json(outgoing,503,{state:'unavailable'}); }
    }
    if (url.pathname === '/api/gui/v1/health') {
      if (incoming.method !== 'GET') return json(outgoing, 405, {state:'read-only'});
      if (incoming.url !== url.pathname) return json(outgoing, 400, {state:'invalid'});
      const {status,body} = await swingHealth(process.env.PRISM_SWING_HEALTH);
      return json(outgoing, status, body);
    }
    if (['/api/gui/v1/kis-account','/api/gui/v1/paper-account'].includes(url.pathname)) {
      try {
        const raw = await bodyOf(incoming, 32768);
        const [status, data] = await accountResponse(incoming, url, raw.length ? JSON.parse(raw) : undefined);
        return json(outgoing, status, data);
      } catch (error) { return json(outgoing, error.status ?? 400, {state:'invalid'}); }
    }
    if (url.pathname === '/api/gui/v1/snapshot') {
      if (incoming.method !== 'GET') return json(outgoing, 405, {state: 'read-only'});
      try {
        // The live board has no symbol, price series or dependency on the paper database.
        const view=url.searchParams.get('view');
        const board=['live-status','live-policy'].includes(view) && url.searchParams.size===1;
        const watch=process.env.PRISM_WATCH_ROOT;
        if (view==='watchlist' && url.searchParams.size===1)
          return json(outgoing,200,{view,left:leftRows(watch),items:await Promise.all((await watchRows(watch)).map(async row=>
            ({...row,paper:await paperSummary(watch,row.ticker)})))});
        // The status page is read every five seconds and shows the run only. The policy board stays in its own view.
        const status=board && view==='live-status';
        const result = board ? {status:200,body:{view,live:status?{}:{items:[],mode:'UNAVAILABLE'}}}
          : view === "paper-policy" && url.searchParams.has("date")
            ? process.env.PRISM_WATCH_ROOT && url.searchParams.get('ticker')!=='010060'
              ? await watchSnapshot(process.env.PRISM_WATCH_ROOT,url.searchParams)
              : await studySession(url.searchParams)
            : await attachBoard(await guiSnapshot(url.searchParams));
        if (controls && board && !status) {
          result.body.live=controls.snapshot();
          // Account figures stay on the operator's status page, here or mirrored on the phone.
          for (const row of result.body.live.items) row.estimate=null;
        }
        if (board) {
          await attachLive(result.body,process.env,trusted);
          if (status) result.body.live.run.ran=await ranPolicies(process.env.PRISM_LIVE_OCI_ROOT,result.body.live.run.today);
          if (status && trusted) result.body.live.run.record=await liveRecord(process.env.PRISM_LIVE_OCI_ROOT,result.body.live.run.today);
          if (status && trusted) for (const {ticker,run} of result.body.live.others??[])
            run.record=await liveRecord(liveRoot(process.env,ticker),run.today);
          // The page may show amounts under another host name. Changes still need a local address.
          if (owner) result.body.live.mirror=true;
        }
        if (result.status===200 && process.env.PRISM_WATCH_ROOT && !url.searchParams.has('date') &&
            ['agentic-decision','paper-policy'].includes(result.body.view))
          result.body.decisionModel=modelSnapshot(process.env.PRISM_WATCH_ROOT,!!process.env.PRISM_PAPER_PYTHON,result.body.ticker);
        if (result.status===200 && result.body.view==='agentic-decision') {
          const state=await paperDecision(process.env.PRISM_WATCH_ROOT,result.body.ticker);
          if (state?.results) state.results=await regularResults(process.env.PRISM_WATCH_ROOT,result.body.ticker,state.results);
          if (state) result.body.paperDecision=state;
          result.body.today=new Date(Date.now()+32400000).toISOString().slice(0,10);
          result.body.calendar=await calendarToday();
          result.body.filings=await recentFilings(process.env.PRISM_WATCH_ROOT,result.body.ticker,result.body.calendar?.previous);
          const {ticker}=result.body;
          // Another stock that trades real money shows its own plans in place of the paper answer.
          if (Object.hasOwn(NAMES,ticker) && (await otherRuns(process.env,Date.now(),trusted)).some(row=>row.ticker===ticker && row.part))
            result.body.traded=true;
          if (ticker==='010060' || result.body.traded) result.body.days=await decisionDays(process.env,Date.now(),ticker,trusted);
        }
        if (result.status===200 && result.body.view==='paper-policy' && !url.searchParams.has('date')) {
          const paper=await paperState(process.env.PRISM_WATCH_ROOT,result.body.ticker);
          if (paper) result.body.forward={...paper,editable:!!process.env.PRISM_PAPER_PYTHON};
        }
        return json(outgoing, result.status, result.body);
      } catch {
        return json(outgoing, 503, {state: 'not-ready'});
      }
    }
    if (url.pathname.startsWith('/api/')) {
      if (['POST', 'PATCH', 'DELETE'].includes(incoming.method ?? '')
          && !isAllowedRequestOrigin(incoming.headers.origin, url.origin, process.env.PRISM_LOCAL_PUBLIC_ORIGIN)) {
        return json(outgoing, 403, {message: '요청 출처를 확인해 주세요.'});
      }
      const endpoint = url.pathname.slice('/api/'.length).replace(/\.json$/, '');
      if (endpoint === 'market-intelligence' && incoming.method !== 'GET')
        return json(outgoing, 405, {state: 'read-only'});
      const handler = api.get(endpoint);
      if (!handler) return json(outgoing, 404, {message: '지원하지 않는 로컬 API입니다.'});
      try {
        const body = ['GET', 'HEAD'].includes(incoming.method ?? 'GET') ? undefined : await bodyOf(incoming);
        const headers = new Headers();
        for (const [name, value] of Object.entries(incoming.headers)) {
          if (value && !['host', 'connection', 'content-length', 'transfer-encoding'].includes(name)) {
            headers.set(name, Array.isArray(value) ? value.join(', ') : value);
          }
        }
        const request = new Request(url, {method: incoming.method, headers, body});
        const result = await handler(request, {user: {id: 'local'}});
        outgoing.writeHead(result.status, Object.fromEntries(result.headers));
        outgoing.end(Buffer.from(await result.arrayBuffer()));
      } catch (error) {
        json(outgoing, error.status ?? 500, {message: error.status ? error.message : '로컬 API 요청을 처리하지 못했습니다.'});
      }
      return;
    }
    await serveStatic(incoming, outgoing, url.pathname);
  });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const host = process.env.PRISM_LOCAL_HOST?.trim() || '127.0.0.1';
  const port = Number.parseInt(process.env.PRISM_LOCAL_PORT ?? '8283', 10);
  if (!['127.0.0.1', '::1', 'localhost'].includes(host)) {
    throw new Error('로컬 대시보드는 loopback 주소에만 바인딩할 수 있습니다.');
  }
  const server = createLocalDashboardServer();
  if (process.env.PRISM_LOCAL_ATTEST === '1') {
    // Resolve the checked-out code here. The manager supplies no expected digest.
    const sha = execFileSync('git', ['rev-parse','--verify','HEAD'], {
      cwd: projectRoot, encoding: 'utf8', timeout: 5000, stdio: ['ignore','pipe','ignore'],
    }).trim();
    if (!/^[0-9a-f]{40}$/.test(sha)) throw Error('dashboard_revision');
    server.prependListener('request', (_, response) => {
      response.setHeader('x-prism-serving-sha', sha);
      response.setHeader('x-prism-process-id', String(process.pid));
    });
  }
  server.listen(port, host, () => console.log('PRISM local dashboard: http://' + host + ':' + port));
  let closing = false;
  const close = () => {
    if (closing) return;
    closing = true;
    server.close(() => { closePrismLocalStores(); process.exit(0); });
  };
  process.on('SIGINT', close);
  process.on('SIGTERM', close);
  if (process.env.PRISM_LOCAL_CONTROL === 'stdio') {
    if (process.connected) process.once('disconnect', close);
    let pending = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', chunk => {
      const lines = (pending + chunk).split(/\r?\n/);
      pending = lines.pop() ?? '';
      if (lines.includes('shutdown')) close();
    });
  }
}
