import {TICKERS} from '../../dashboard/swing/policy-lab/replay.mjs';

const workflow = 'supabase-minute-ingest.yml';
const workflowPath = '.github/workflows/' + workflow;
const api = 'https://api.github.com/repos/CrossGrace/prism-swing-insight/actions/';
const json = (value, status = 200) => Response.json(value, {
  status, headers: {'Cache-Control': 'private, no-store'},
});
const fail = (message, status) => json({message}, status);

export default async function handler(request, context) {
  if (!['GET', 'POST'].includes(request.method)) return fail('GET과 POST 요청을 지원합니다.', 405);
  if (!context?.user?.id) return fail('Netlify 팀 로그인이 필요합니다.', 401);
  const url = new URL(request.url);
  const ticker = url.searchParams.get('ticker');
  if (!TICKERS.has(ticker)) return fail('종목코드를 확인하세요.', 400);
  if (request.method === 'POST' && request.headers.get('origin') !== url.origin) {
    return fail('대시보드에서 분봉 갱신을 요청하세요.', 403);
  }
  const token = Netlify.env.get('PRISM_MINUTE_WORKFLOW_TOKEN');
  if (!token) return fail('한투 분봉 갱신 작업 연결이 설정되지 않았습니다.', 503);
  const github = async (path, options) => {
    const response = await fetch(api + path, {
      ...options, signal: AbortSignal.timeout(10_000), redirect: 'error',
      headers: {Accept: 'application/vnd.github+json', Authorization: 'Bearer ' + token,
        'X-GitHub-Api-Version': '2026-03-10', 'Content-Type': 'application/json'},
    });
    if (!response.ok) throw new Error('GitHub Actions request failed.');
    const body = await response.text();
    return body ? JSON.parse(body) : null;
  };
  try {
    if (request.method === 'POST') {
      const runsPath = 'workflows/' + workflow + '/runs?branch=main&event=workflow_dispatch&per_page=20';
      const existing = await github(runsPath);
      const existingIds = new Set((existing?.workflow_runs ?? []).map(item => item.id));
      await github('workflows/' + workflow + '/dispatches', {
        method: 'POST', body: JSON.stringify({ref: 'main', inputs: {ticker, refresh: true}}),
      });
      // workflow_dispatch returns HTTP 204, so resolve its run id from the
      // new run instead of expecting a JSON body from GitHub. Excluding the
      // pre-dispatch list prevents reusing a recent run with the same title.
      const deadline = Date.now() + 12_000;
      while (Date.now() < deadline) {
        const result = await github(runsPath);
        const run = result?.workflow_runs?.find(item => [workflowPath, workflowPath + '@refs/heads/main'].includes(item.path)
          && item.event === 'workflow_dispatch' && item.head_branch === 'main'
          && item.display_title === 'Refresh KIS minute bars · ' + ticker
          && !existingIds.has(item.id));
        if (Number.isSafeInteger(run?.id) && run.id > 0) return json({id: run.id}, 202);
        await new Promise(resolve => setTimeout(resolve, 1000));
      }
      return fail('분봉 작업은 요청했지만 GitHub 실행 번호를 확인하지 못했습니다. Actions 실행 목록을 확인하세요.', 504);
    }
    const id = url.searchParams.get('id');
    if (!/^\d{1,16}$/.test(id ?? '')) return fail('분봉 갱신 작업 번호를 확인하세요.', 400);
    const run = await github('runs/' + id);
    if (![workflowPath, workflowPath + '@refs/heads/main'].includes(run.path) || run.event !== 'workflow_dispatch'
        || run.head_branch !== 'main' || run.display_title !== 'Refresh KIS minute bars · ' + ticker) {
      return fail('선택한 종목의 분봉 갱신 작업을 확인하세요.', 404);
    }
    const status = run.status !== 'completed' ? 'pending' : run.conclusion === 'success' ? 'completed' : 'failed';
    if (status !== 'completed') return json({status});
    const {artifacts} = await github('runs/' + id + '/artifacts?per_page=10');
    const datasetId = artifacts?.find(artifact => !artifact.expired && /^minute-dataset-[0-9a-f]{64}$/.test(artifact.name))
      ?.name.slice('minute-dataset-'.length);
    // During a production rollout, a running job may still use the previous workflow.
    return json({status, ...(datasetId ? {datasetId} : {})});
  } catch {
    return fail('분봉 갱신 작업을 확인하지 못했습니다.', 502);
  }
}
