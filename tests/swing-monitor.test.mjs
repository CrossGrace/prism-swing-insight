import test from 'node:test';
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
  const put=(file,value)=>writeFile(join(root,file),JSON.stringify(value),{mode:0o600});
  return {put,read:(data=body,ms=now)=>systemReport(data,env,ms)};
}

test('R1 shows only current live KIS aggregates including alternate reference and missing records',async()=>{
  const {put,read}=await fixtures();
  const cutoff=day+'T08:33:00+09:00',receivedAt=day+'T08:33:12.876543+09:00';
  const write=(ticker,n,status,patch={})=>put(day+'/'+ticker+'.json',{version:1,origin:'live',decisionEligible:false,
    ticker,day,cutoff,receivedAt,quality:{titles:n,tagged:n,nameHit:n,status},
    titles:Array.from({length:n},(_,i)=>({publishedAt:cutoff,tagged:true,title:'PRIVATE'+i,id:'PRIVATE'+i})),...patch});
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
    {titles:Array(3).fill({publishedAt:at,tagged:true})}]){
    await write('010060',3,'OK',patch);
    const bad=await read();
    assert.equal(bad.kisTitles['010060'],null);
    assert.equal(bad.state,report.state);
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
