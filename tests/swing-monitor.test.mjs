import test from 'node:test';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import assert from 'node:assert/strict';
import {mkdir,mkdtemp,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {systemReport} from '../server/handlers/system-health.mjs';
import * as gui from '../dashboard/swing/gui/health.mjs';

const day='2026-12-24',previous='2026-12-23',at=day+'T09:30:00+09:00',now=Date.parse(at);
const body={at,session:true,calendar:{day,previous,open:'09:00',close:'15:30'},
  stale:false,rows:{},symbols:{},oci:{collect:'FAILED',verify:'PARTIAL',decision:'PAPER_READY',final:'HOLD'}};
async function fixtures(){
  const root=await mkdtemp(join(tmpdir(),'swing-monitor-'));
  await mkdir(join(root,day));
  const env={PRISM_LIVE_OCI_ROOT:root,PRISM_KIS_TITLES_ROOT:root,PRISM_SWING_RESEARCH_ROOT:root};
  const put=(file,value)=>writeFile(join(root,file),typeof value==='string'?value:JSON.stringify(value),{mode:0o600});
  return {put,read:(data=body,ms=now)=>systemReport(data,env,ms)};
}

test('R1 shows only current live KIS aggregates including alternate reference and missing records',async()=>{
  const {put,read}=await fixtures();
  const cutoff=day+'T08:33:00+09:00',receivedAt=day+'T08:33:12.876543+09:00';
  const title=i=>({id:'PRIVATE'+i,publishedAt:cutoff,tagged:true,title:'OCI 에스엘 PRIVATE '+i});
  const write=(ticker,n,status,patch={})=>{
    const packet={cutoff,day,decisionEligible:false,
      flows:[{day:previous,foreign:1,institution:2}],
      numbers:[{basis:'market_close',id:'KIS.0001',observedDay:previous,value:101.25}],origin:'live',
      quality:{nameHit:n,status,tagged:n,titles:n},receivedAt,ticker,
      titles:Array.from({length:n},(_,i)=>title(i)),version:1,...patch};
    const hash=createHash('sha256').update(JSON.stringify(packet)).digest('hex');
    return put(day+'/'+ticker+'.json',JSON.stringify(packet).replace(',"numbers":',',"inputHash":"'+hash+'","numbers":'));
  };
  await write('010060',3,'OK');
  await write('005850',1,'THIN');
  await write('005930',0,'MISSING');
  await write('000660',3,'OK');
  const report=await read();
  assert.deepEqual(Object.keys(report.kisTitles).sort(),['005850','005930','010060']);
  assert.deepEqual(report.kisTitles['010060'],{count:3,quality:'OK',receivedAt});
  const text=gui.titleSummary(report.kisTitles,true).join(' ');
  assert.match(text,/대체 참고 자료.*OCI홀딩스.*3건.*OK.*08:33:12.*에스엘.*1건.*THIN.*삼성전자.*없음/);
  assert.doesNotMatch(JSON.stringify(report)+text,/PRIVATE|000660/);
  for(const patch of [{origin:'reconstructed'},{day:previous},{ticker:'005930'},{decisionEligible:true},
    {receivedAt:day+'T09:35:00+09:00'},{cutoff:at},{titles:[]},{quality:{status:'PRIVATE',titles:3}},
    {titles:[title(0),title(1),{...title(2),publishedAt:at}]},
    {titles:[title(0),title(1),{...title(2),id:title(1).id}]},
    {titles:[title(0),title(1),{...title(2),title:title(1).title}]},
    {titles:[0,1,2].map(i=>({...title(i),title:'unrelated '+i}))},
    {quality:{nameHit:0,status:'OK',tagged:3,titles:3}},
    {quality:{nameHit:3,status:'THIN',tagged:3,titles:3}}]){
    await write('010060',3,'OK',patch);
    const bad=await read();
    assert.equal(bad.kisTitles['010060'],null);
    assert.equal(bad.state,report.state);
  }
  await write('010060',1,'OK');
  assert.equal((await read()).kisTitles['010060'],null);
});

test('R1 checks Python writer bytes including float values and rejects altered hashes',async()=>{
  const {put,read}=await fixtures();
  const raw=execFileSync('python3',['-B','-c',`
from datetime import datetime
from mi_service.store import encode
from tools.kis_titles import packet
rows=[dict(id=str(i),publishedAt='2026-12-24T08:33:00+09:00',tagged=True,
           title='OCI PRIVATE '+str(i)) for i in range(3)]
print(encode(packet('010060','2026-12-24','2026-12-23',rows,100.0,(1,2),live=True,
             received=datetime.fromisoformat('2026-12-24T08:33:12+09:00'))),end='')
`],{encoding:'utf8'});
  const file=day+'/010060.json';
  assert.match(raw,/"value":100\.0/);
  await put(file,raw);
  assert.equal((await read()).kisTitles['010060']?.quality,'OK');
  const hash=JSON.parse(raw).inputHash;
  for(const bad of [raw.replace(hash,'0'.repeat(64)),raw.replace('100.0','100'),raw.replace('PRIVATE','changed'),
    raw.replace(',"inputHash":"'+hash+'"','')]){
    await put(file,bad);
    assert.equal((await read()).kisTitles['010060'],null);
  }
});

test('monitor restricts reason codes, current OCI status and prior evening publications',async()=>{
  const {put,read}=await fixtures();
  const status={version:1,date:day,at,ticker:'010060',mode:'DRY_RUN',buyBlocks:['DAY_LOSS'],
    position:{qty:8,avg:998877},limits:{hit:'DAY'},openOrders:[],lastReconcile:{ok:true,at}};
  const save=patch=>put(day+'/status.json',{...status,...patch});
  await save({});
  for(const mode of ['development','forward'])await put(mode+'.json',{mode,profile:'SWING-BLIND-v1',
    status:'CONTINUE_CAPTURE',holdout:'LOCKED',decisionEligible:false,archivedAt:previous+'T20:22:12+09:00',digest:'PRIVATE'});
  const report=await read();
  assert.deepEqual(report.oci.monitor,{held:true,limitHit:'DAY',buyBlocks:['DAY_LOSS']});
  assert.deepEqual(report.evening,{day:previous,serviceFailed:null,development:'CONTINUE_CAPTURE',forward:'CONTINUE_CAPTURE'});
  const failed=await read({...body,rows:{services:{state:'error',values:{eveningFailed:true}}}});
  assert.equal(failed.evening.serviceFailed,true);
  assert.equal(failed.evening.forward,'CONTINUE_CAPTURE');
  await save({limits:{hit:'PRIVATE'},buyBlocks:['PRIVATE'],position:{}});
  const bad=await read();
  assert.deepEqual(bad.oci.monitor,{held:null,limitHit:null,buyBlocks:null});
  assert.doesNotMatch(JSON.stringify([report,bad]),/998877|PRIVATE/);
  await save({limits:{hit:null},position:null,buyBlocks:[]});
  assert.deepEqual((await read()).oci.monitor,{held:false,limitHit:'NONE',buyBlocks:[]});
  assert.deepEqual((await read(body,now+181000)).oci.monitor,{held:null,limitHit:null,buyBlocks:null});
  assert.equal((await read(body,now+8*3600000)).evening.forward,null);
});
