// Read-only projection of the R5 plan. Prices and weights are policy, so every view may show them.
// Quantities, cash and holdings are never read into the result.
import {readFileSync} from 'node:fs';
import {lstat,readFile,readdir} from 'node:fs/promises';
import {join} from 'node:path';
import {researchLimit} from '../../tools/point_b_agentic.mjs';

const need=ok=>{if(!ok) throw Error('INVALID_R5_PLAN');};
const between=(v,low,high)=>Number.isFinite(v) && v>=low && v<=high;
const rising=v=>v.every((x,i)=>!i || x>v[i-1]);
const kstDay=ms=>new Date(ms+32400000).toISOString().slice(0,10);

async function own(file,max=1_000_000) {
  const stat=await lstat(file);
  need(stat.isFile() && stat.size<=max && !(stat.mode&0o077) && stat.uid===process.getuid());
  return readFile(file,'utf8');
}

// The same limits as check_terms() in tools/swing_live_r5.py. A doubtful plan is not repaired for display.
export function terms(p,anchor) {
  need(between(anchor,1,1e8) && [p.levels,p.weights,p.targets].every(Array.isArray));
  need(p.levels.length===6 && p.levels.every(x=>between(x,1,90)) && rising(p.levels));
  need(p.weights.length===6 && p.weights.every(w=>Number.isInteger(w) && between(w,1,100)));
  const total=p.weights.reduce((a,b)=>a+b,0);
  need(total<=100 && [0,3].includes(p.targets.length) && p.targets.every(x=>between(x,.5,29)) && rising(p.targets));
  need(between(p.stop,2,15) && [1,6].includes(p.stopFrom) && Number.isInteger(p.hold) && between(p.hold,2,10));
  need(['open','close'].includes(p.exitAt));
  const plan={anchor,total,stop:p.stop,stopFrom:p.stopFrom,targets:p.targets,hold:p.hold,exitAt:p.exitAt,
    stages:p.levels.map((level,i)=>({stage:i+1,level,weight:p.weights[i],price:researchLimit(anchor*(1-level/100))}))};
  return adapt[p.policy]?.(plan)??plan;
}

// R6 and R7 write into the ledger book of R5 and trade the same morning plan, but the sixth price sells everything and the
// last day ends in the closing auction. See tools/swing_live_r6.py. R7 keeps winners longer: FIRST_LOOK and LAST_DAY of
// tools/swing_live_r7.py. A held plan carries its money. For the plan of this morning it is read from those rules, and a
// folder without them shows no plan instead of the weights of the AI.
const r6=p=>({...p,stages:p.stages.slice(0,5),total:p.total-p.stages[5].weight,stopFrom:1,sellAll:p.stages[5].price});
const r7=p=>({...r6(p),targets:[],hold:10,exitAt:'close',winnersUntil:40});
// A1 takes only its first price from the morning. Its places count from the average price of the first buy, so before that buy
// they are a preview from the price of the plan. The numbers are those of tools/swing_live_a1.py.
function a1(p) {
  const rules=readFileSync(new URL('../../tools/swing_live_a1.py',import.meta.url),'utf8');
  const numbers=name=>new RegExp('^'+name+' = \\(?([\\d, ]+)','m').exec(rules)[1].split(',').map(Number);
  const [first]=numbers('FIRST'), [gain]=numbers('GAIN'), places=numbers('PLACES'), base=p.stages[0].price;
  return {...p,anchor:base,total:100,targets:[],stop:null,stopFrom:null,hold:null,exitAt:null,a1:{gain},stages:[{stage:1,level:0,weight:first,price:base},
    ...places.map((down,i)=>({stage:i+2,level:down,weight:(100-first)/places.length,price:researchLimit(base*(1-down/100))}))]};
}
// R10 finds its first price on the lines of the chart when the session begins, so before that there is no price to show. The later
// places are a preview without lines. The numbers are those of tools/swing_live_r10.py. OWN holds the name and the parts of one stock.
function r10(p,first,ticker) {
  const rules=readFileSync(new URL('../../tools/swing_live_r10.py',import.meta.url),'utf8');
  const line=name=>new RegExp('^'+name+' = (.+?) *(#|$)','m').exec(rules)[1], numbers=text=>text.match(/\d+/g).map(Number);
  const own=new RegExp("'"+ticker+"': \\('(\\w+)', \\(([\\d, ]+)\\)\\)").exec(line('OWN'));
  const parts=numbers(own?own[2]:line('PARTS')), flat=numbers(line('SALES')), step=numbers(/^NEAR, FAR, STEP = ([\d, ]+)/m.exec(rules)[1])[2];
  const sales=flat.filter((_,i)=>i%2===0).map((gain,i)=>[gain,flat[2*i+1]]), prices=[];
  if(first?.price) for(const _ of parts) prices.push(prices.length?researchLimit(prices.at(-1)*(1-step/100)):first.price);
  return {...p,anchor:first?.price??null,total:100,targets:[],stop:null,stopFrom:null,hold:null,exitAt:null,a1:{policy:'r10',name:own?own[1]:'R10',part:parts[0],gain:sales[0][0],sales,by:first?.by??null,...(first?.held?{held:true}:{})},
    stages:prices.map((price,i)=>({stage:i+1,level:Math.round(1000*(1-price/prices[0]))/10,weight:parts[i],price}))};
}
const adapt={r6,r7,a1,r10};
function money(plan) {
  try {
    const rules=readFileSync(new URL('../../tools/swing_live_r7.py',import.meta.url),'utf8');
    const percent=[.../^MONEY = \(([\d, ]+)\)/m.exec(rules)[1].split(',').map(Number),0];
    return {...plan,stages:plan.stages.map((s,i)=>({...s,weight:percent[i]})),total:percent.reduce((a,b)=>a+b)};
  } catch { return null; }
}
export const bookOf=policy=>policy in adapt?'r5':policy;
// `first` is what the executor says about the first buy of today. Only R10 needs it, and the stock.
export function planOf(policy,plan,first=null,ticker=null) {
  if(!(policy in adapt) || plan.state!=='ok') return plan;
  try {
    const own=policy==='r7'?money(plan):plan;
    return own?adapt[policy](own,first,ticker):{state:'invalid'};
  } catch { return {state:'invalid'}; }
}

// A reader without amounts gets the same answer with and without shares. The executor tells the first price of R10 only without shares,
// so its absence would tell of them.
export const hideFirst=plan=>plan.a1?.policy==='r10'?{...plan,anchor:null,stages:[],a1:{...plan.a1,by:'PRIVATE'}}:plan;

// The places of shares bought under A1 or R10, as the executor counts them. The deeper ones appear once they are open.
export function fixedPlan({a1:v,stage}) {
  if(v.policy==='r10') return !v.p1 || !v.places.length || !v.sales.length || v.places.some(x=>!x.stage || !x.price)?{state:'invalid'}:
    {state:'ok',anchor:v.p1,total:100,targets:[],stop:null,stopFrom:null,hold:null,exitAt:null,a1:v,
      stages:v.places.map(x=>({stage:x.stage,level:x.down,weight:null,price:x.price,money:x.money}))};
  if(!v.p1 || !v.places.length || v.places.some(x=>!x.stage || !x.price || x.down===null)) return {state:'invalid'};
  return {state:'ok',anchor:v.p1,total:100,targets:[],stop:null,stopFrom:null,hold:null,exitAt:null,a1:v,stages:[{stage:1,level:0,weight:null,price:v.p1},
    ...v.places.filter(x=>x.stage<=6 || x.stage<=stage || x.money!==null).map(x=>({stage:x.stage,level:x.down,weight:null,price:x.price,money:x.money}))]};
}

function opinion(v,text) {
  const a=v.answer, name=[/astra/i.test(v.model)?'Astra':/luna/i.test(v.model)?'Luna':'AI',text(v.effort,16)].filter(Boolean).join(' ');
  if(v.invalid!==null || !a) return {name,state:'invalid'};
  return {name,state:'ok',action:['ALLOW','WAIT','AVOID'].includes(a.action)?a.action:null,
    risk:['LOW','MEDIUM','HIGH'].includes(a.risk)?a.risk:null,
    firstDip:Number.isFinite(a.firstDip)?a.firstDip:null,rationale:text(a.rationale,400),warning:text(a.warning,400)};
}

export async function todayPlan(root,ticker,today,now,text) {
  const folder=join(root,ticker,today);
  try {
    const p=JSON.parse(await own(join(folder,'plan.json')));
    const done=Date.parse(p.completed);
    need(p.version===1 && p.policy==='r5' && p.ticker===ticker && p.date===today && done<=now+5000 && kstDay(done)===today);
    need(['ALLOW','WAIT'].includes(p.status));
    const opinions=await Promise.all(['m','h','l'].map(id=>own(join(folder,id,'answer.json'))
      .then(v=>opinion(JSON.parse(v),text)).catch(()=>({name:'AI',state:'missing'}))));
    // The recipe is source/first dip/gap/…; the two numbers scale the averaged opinions.
    const [dip,gap]=String(p.recipe).split('/').slice(1,3).map(Number);
    return {state:'ok',at:new Date(done).toISOString(),status:p.status,...terms(p,p.priorClose),opinions,
      scale:dip===gap && between(dip,.1,10)?dip:null};
  } catch(err) { return {state:err.code==='ENOENT'?'missing':'invalid'}; }
}

// OCI's 08:40 session also searches the web. The executor reads the same file for its veto.
export async function extraOpinion(folder,ticker,today,now,text) {
  try {
    const v=JSON.parse(await own(join(folder,today,'plan.json'))), done=Date.parse(v.completed);
    need(v.date===today && (v.ticker??ticker)===ticker && v.mode==='PAPER_ONLY' && v.decisionEligible===false && done<=now+5000 && kstDay(done)===today && v.answer);
    return opinion({invalid:null,model:v.decisionModel?.model,effort:v.decisionModel?.effort,answer:v.answer},text);
  } catch(err) { return {name:'AI',state:err.code==='ENOENT'?'missing':'invalid'}; }
}

// A position keeps the plan of its entry day, and the executor repeats it in each ladder it writes. R7 writes none after
// the tenth day and can hold for forty.
export async function heldPlan(root,today) {
  try {
    const days=(await readdir(root)).filter(d=>/^\d{4}-\d\d-\d\d$/.test(d) && d<=today).sort().reverse().slice(0,60);
    for(const date of days) {
      const log=await own(join(root,date,'events.jsonl'),16_000_000).catch(err=>{if(err.code==='ENOENT') return ''; throw err;});
      for(const line of log.split('\n').reverse()) {
        if(!line.includes('"plan"') || !line.includes('LIVE/r5')) continue;
        const e=JSON.parse(line);
        if(e.type==='plan' && e.book==='LIVE/r5') return {state:'ok',date,...terms(e.r5,e.anchor)};
      }
    }
    return {state:'missing'};
  } catch { return {state:'invalid'}; }
}
