import {statefulSimulation} from './agentic_stateful.mjs';
import {marketIntelligenceStore} from './market_intelligence_store.mjs';
import {requestDatasets, requestTable} from './supabase_minute_store.mjs';
import {decodeJob} from './agentic_job_envelope.mjs';
const {SUPABASE_URL:url,SUPABASE_SECRET_KEY:key,OPENAI_API_KEY:llm}=process.env;
const input=decodeJob(process.env.AGENTIC_JOB_REQUEST,key);
if(!url||!key||!llm||typeof input.owner!=='string'||!input.owner||!/^[0-9a-f-]{36}$/i.test(input.runId??'')||!/^[0-9a-f]{64}$/.test(input.datasetId??'')) throw Error('Missing job configuration');
const existing=await requestTable(url,key,'prism_simulation_runs',{id:'eq.'+input.runId,owner_id:'eq.'+input.owner,select:'id',limit:1});
if((await existing.json()).length) {console.log('Run already saved');process.exit(0);}
const res=await requestDatasets(url,key,{ticker:'eq.'+input.ticker,id:'eq.'+input.datasetId,select:'dataset',limit:1});
const [entry]=await res.json();
if(!entry) throw Error('Dataset not found');
const rates=process.env.AGENTIC_COST_RATES ? JSON.parse(process.env.AGENTIC_COST_RATES) : undefined;
const run=await statefulSimulation(entry.dataset,input,{store:marketIntelligenceStore(url,key),key:llm,rates,progress:({date,done,total})=>console.log(date,done+'/'+total)});
const saved=await requestTable(url,key,'prism_simulation_runs',{on_conflict:'id',select:'id'},{method:'POST',body:JSON.stringify({id:input.runId,owner_id:input.owner,...run}),prefer:'resolution=ignore-duplicates,return=representation'});
if(!(await saved.json()).length) {
 const check=await requestTable(url,key,'prism_simulation_runs',{id:'eq.'+input.runId,owner_id:'eq.'+input.owner,select:'id',limit:1});
 if(!(await check.json()).length) throw Error('Result not saved');
}
console.log('Simulation result saved');
