import {randomUUID} from 'node:crypto';
import {encodeJob, jobTitle} from '../../tools/agentic_job_envelope.mjs';
import {TICKERS} from '../../dashboard/swing/policy-lab/replay.mjs';
import {orderPlanPolicy} from '../../dashboard/swing/policy-lab/runtime/order-plans.mjs';
import {requestTable} from '../../tools/supabase_minute_store.mjs';
const workflow = 'agentic-stateful.yml';
const root = 'https://api.github.com/repos/CrossGrace/prism-swing-insight/actions/';
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const reply = (value,status=200) => Response.json(value,{status,headers:{'Cache-Control':'private, no-store'}});
const day = s => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && new Date(s).toJSON()?.slice(0,10) === s;
export default async function handler(request, context) {
  const owner = context?.user?.id;
  if (!owner) return reply({message:'Netlify 팀 로그인이 필요합니다.'},401);
  if (!['GET','POST'].includes(request.method)) return reply({message:'GET, POST만 지원합니다.'},405);
  const url = new URL(request.url);
  const token = Netlify.env.get('PRISM_MINUTE_WORKFLOW_TOKEN');
  const secret=Netlify.env.get('SUPABASE_SECRET_KEY');
  if (!secret || secret.length<24) return reply({message:'서버 작업 암호화 키가 설정되지 않았습니다.'},503);
  if (!token) return reply({message:'서버 작업 실행 토큰이 설정되지 않았습니다.'},503);
  const gh = async (path, options={}) => {
    const response = await fetch(root + path,{...options,signal:AbortSignal.timeout(10000),redirect:'error',headers:{Authorization:'Bearer '+token,Accept:'application/vnd.github+json','X-GitHub-Api-Version':'2026-03-10','Content-Type':'application/json'}});
    if (!response.ok) throw new Error('GitHub workflow request failed');
    return response.json();
  };
  try {
    if (request.method === 'POST') {
      if (request.headers.get('origin') !== url.origin) return reply({message:'요청 출처를 확인하세요.'},403);
      const raw = await request.text();
      if (Buffer.byteLength(raw)>8192) return reply({message:'요청이 너무 큽니다.'},413);
      let input;
      try {
        const p=JSON.parse(raw);
        if (!TICKERS.has(p.ticker) || !/^[0-9a-f]{64}$/.test(p.datasetId??'') || !day(p.start) || !day(p.end) || p.start>p.end || !Number.isSafeInteger(p.initialCapital) || p.initialCapital<=0 || p.initialCapital>1e9) throw Error('입력 범위 오류');
        input={ticker:p.ticker,datasetId:p.datasetId,start:p.start,end:p.end,initialCapital:p.initialCapital,policy:orderPlanPolicy(p.policy)};
      } catch {return reply({message:'종목, 정책 및 기간을 확인하세요.'},400);}
      const runId=randomUUID();
      // Preview cannot dispatch unmerged workflow code on main.
      const {workflow_run_id:id}=await gh('workflows/'+workflow+'/dispatches',{method:'POST',body:JSON.stringify({ref:'main',inputs:{request:encodeJob({...input,owner,runId},secret),job_title:jobTitle(owner,runId,secret)}})});
      if (!Number.isSafeInteger(id)||id<1) throw Error('Missing workflow id');
      return reply({id,runId},202);
    }
    const id=url.searchParams.get('id'), runId=url.searchParams.get('runId');
    if (!/^\d{1,16}$/.test(id??'') || !uuid.test(runId??'')) return reply({message:'작업 ID를 확인하세요.'},400);
    const run=await gh('runs/'+id);
    if (run.event!=='workflow_dispatch'||run.head_branch!=='main'||!['.github/workflows/'+workflow,'.github/workflows/'+workflow+'@refs/heads/main'].includes(run.path)||run.display_title!==jobTitle(owner,runId,secret)) return reply({message:'작업을 찾을 수 없습니다.'},404);
    if(run.status!=='completed') return reply({status:run.status});
    if(run.conclusion!=='success') return reply({status:'failed',conclusion:run.conclusion});
    const response=await requestTable(Netlify.env.get('SUPABASE_URL'),Netlify.env.get('SUPABASE_SECRET_KEY'),'prism_simulation_runs',{id:'eq.'+runId,owner_id:'eq.'+owner,select:'id',limit:1});
    const [saved]=await response.json();
    return reply({status:saved?'completed':'missing_result'});
  } catch {return reply({message:'서버 작업을 처리하지 못했습니다. GitHub workflow 및 연결 상태를 확인하세요.'},502);}
}
