import {lstat,readFile} from 'node:fs/promises';
import {join} from 'node:path';

const cut = (v,n=120)=>typeof v==='string'?v.slice(0,n):null;
const number = v=>Number.isFinite(v)?v:null;
const fields = (v,names)=>Object.fromEntries(names.split(' ').map(k=>[k,number(v?.[k])]));
const summary = v=>fields(v,'net drawdown count wins losses winRate avgWin avgLoss payoff shares orders entries');
function extractSimulation(row) {
  if(row.mode!=='PRICE_ONLY_RESEARCH' || row.version!==1 || row.completed<0 ||
      !Number.isInteger(row.completed) || !Number.isInteger(row.expected) || row.completed>row.expected) return null;
  const s={...fields(row,'days completed expected'),status:cut(row.status),coverageStatus:cut(row.coverageStatus)??(row.coverage?.missingMinutes?'PARTIAL':'UNKNOWN'),from:cut(row.from),to:cut(row.to),
    updated:cut(row.updated),coverage:fields(row.coverage,'sessions bars missingMinutes')};
  if(s.status==='COMPLETE') {
    if(s.completed!==s.expected || s.expected!==66 || row.execution!=='krx-equities-v1') return null;
    for (const key of ['normal','stress']) {
      if(!row[key]?.fixed || !row[key]?.candidate) return null;
      s[key]={fixed:summary(row[key].fixed),candidate:summary(row[key].candidate)};
    }
  }
  return s;
}
function extractPrices(v) {
  const bar=x=>({through:cut(x?.through),...fields(x,'count sma121 regularClose close'),closeVerified:x?.closeVerified===true,
    gaps:Array.isArray(x?.gaps)?x.gaps.length:number(x?.gaps)});
  return {status:v.lastAttempt?.status==='ERROR'?'ERROR · 이전 저장값':cut(v.status),asOf:cut(v.as_of),calendarThrough:cut(v.calendarThrough),calendarWarning:v.calendarWarning===true,daily:bar(v.daily),minute:bar(v.minute),
    patterns:Object.fromEntries(['1m','5m','1d','1w'].map(k=>[k,{
      status:cut(v.patterns?.[k]?.status),matches:number(v.patterns?.[k]?.matches)}]))};
}
function extractCompany(v) {
  return {date:cut(v.report_date),phase:cut(v.phase),received:cut(v.collected_at),status:cut(v.status),
    sections:v.sections.concat(v.profile?.sections??[]).slice(0,10).map(x=>({id:cut(x.id),summary:cut(x.summary,2000),
      sources:(x.sources??[]).slice(0,8).filter(y=>/^https:\/\//i.test(y.url)).map(y=>({
        title:cut(y.title),url:cut(y.url,1024),date:cut(y.date)}))}))};
}
export async function watchSummary(root,ticker,view) {
  if(!root || !/^\d{6}$/.test(ticker)) return null;
  async function load(file,extract) {
    try {
      const folder=join(root,ticker), path=join(folder,file+'.json');
      if(!(await lstat(folder)).isDirectory()) return null;
      const meta=await lstat(path);
      if(!meta.isFile() || meta.size>2_000_000) return null;
      const v=JSON.parse(await readFile(path,'utf8'));
      if(v.decisionEligible!==false || (v.ticker??v.symbol)!==ticker || v.symbol && v.symbol!==ticker) return null;
      return extract(v);
    } catch { return null; }
  }
  const prices=await load('prices',extractPrices);
  const simulation=await load('simulation',extractSimulation);
  const company=view==='market-intelligence'?await load('company',extractCompany):null;
  const corrected=ticker==='010060' && view==='live-policy'?await load('corrected',v=>{
    if(v.execution!=='krx-equities-v1' || v.mode!=='PRICE_ONLY_RESEARCH') return null;
    return {fixed:summary(v.normal.fixed),candidate:summary(v.normal.candidate)};
  }):null;
  return {prices,company,simulation,corrected,decisionEligible:false};
}
