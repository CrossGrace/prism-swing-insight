import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,readFileSync,rmSync,symlinkSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {DatabaseSync} from 'node:sqlite';
import {attachBoard} from '../server/handlers/oci-board.mjs';
import {displayHistory} from '../server/handlers/db1-indicators.mjs';

const id='FRED.NASDAQCOM', at='2026-12-22T05:35:00Z';
const row=(date,value)=>({date,value});
const entry=(rows,patch={})=>({received:at,error:null,rows,...patch});
function fixture(t) {
  const root=mkdtempSync(join(tmpdir(),'display-fred-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const ref=join(root,'local-feed','reference'),cache=join(root,'display');
  mkdirSync(ref,{recursive:true});
  mkdirSync(cache);
  const file=join(ref,'mi.sqlite3'), history=join(cache,'history.json');
  const db=new DatabaseSync(file);
  db.exec(`CREATE TABLE config(lane); INSERT INTO config VALUES ('archive');
    CREATE TABLE series(entity,slot,source,quality,captured,available,inserted,day,origin,payload);
    CREATE TABLE summary(entity,slot,source,quality,captured,available,inserted,day,origin,vintage);`);
  const stamp='2026-12-21T00:00:00.000000+00:00';
  db.prepare("INSERT INTO series VALUES (?,'1d','DAILY','complete',?,?,?,?,'observed',?)").run(
    id,stamp,stamp,stamp,'2026-12-18',JSON.stringify({id:'NASDAQCOM',observationDate:'2026-12-18',value:3,status:'current'}));
  db.close();
  const env={PRISM_OCI_BOARD_ROOT:root,PRISM_DISPLAY_FRED_ROOT:cache};
  const save=(series,patch={})=>writeFileSync(history,JSON.stringify({version:1,checkedAt:at,series,...patch}));
  async function read(asOf=at,view='market-intelligence',config=env) {
    const ticker='005930',watch={ticker,decisionEligible:false};
    await attachBoard({status:200,body:{ticker,watch,view,mi:{asOf}}},config,async()=>[]);
    return watch;
  }
  return {file,history,save,read,env};
}

test('the market chart merges dated observations only after receipt, leaving DB1 and other views untouched',async t=>{
  const {file,read,save,env}=fixture(t), before=readFileSync(file);
  save({[id]:entry([row('2026-12-21',5),row('2026-12-18',4),row('2026-12-17',2)]),
    'FRED.UNRATE':entry([row('2026-11-01',4)])});
  const old=await read('2026-12-22T05:34:59.999Z');
  assert.deepEqual(old.indicators[id].map(p=>p.value),[3]);
  assert.equal(old.indicatorStatus,undefined);
  const now=await read();
  assert.deepEqual(now.indicators[id].map(p=>p.value),[5,4,2]);
  assert.equal(now.indicators[id][0].origin,'display');
  assert.deepEqual(now.indicatorStatus[id],{latest:'2026-12-21',received:at,checkedAt:at,error:null,
    delayed:false,expectedDate:'2026-12-21',awaiting:false});
  const health=await displayHistory(env.PRISM_DISPLAY_FRED_ROOT,at);
  assert.deepEqual(health.indicatorStatus,now.indicatorStatus);
  assert.equal(now.indicatorStatus['FRED.UNRATE'].expectedDate,null);
  assert.equal(now.indicatorStatus['FRED.UNRATE'].awaiting,null);
  assert.equal(now.decisionEligible,false);
  assert.deepEqual((await read(at,'market-intelligence',{PRISM_OCI_BOARD_ROOT:env.PRISM_OCI_BOARD_ROOT})).indicators,old.indicators);
  for(const view of ['agentic-decision','paper-policy','live-status'])
    assert.deepEqual(await read(at,view),{ticker:'005930',decisionEligible:false});
  assert.deepEqual(readFileSync(file),before);
});

test('source publication, refresh failures and the 10-hour collection delay are independent',async t=>{
  const {save,read}=fixture(t);
  save({[id]:entry([row('2026-12-18',5)]),
    'FRED.SP500':entry([row('2026-12-18',1)],{received:'2026-12-21T11:00:00Z',error:'network'}),
    'FRED.VIXCLS':entry([],{received:null,error:'http'})});
  const data=await read('2026-12-22T15:35:00Z');
  assert.equal(data.indicatorStatus[id].delayed,false);
  assert.equal(data.indicatorStatus[id].awaiting,true);
  assert.equal(data.indicatorStatus['FRED.SP500'].error,'network');
  assert.equal(data.indicatorStatus['FRED.SP500'].awaiting,null);
  assert.equal(data.indicators['FRED.SP500'][0].received,'2026-12-21T11:00:00Z');
  assert.equal(data.indicatorStatus['FRED.VIXCLS'].latest,null);
  assert.equal(data.indicatorStatus['FRED.VIXCLS'].error,'http');
  const late=await read('2026-12-22T15:35:01Z');
  assert.equal(late.indicatorStatus[id].delayed,true);
  assert.equal(late.indicatorStatus[id].awaiting,null);
  const preClose='2026-12-21T20:59:59Z';
  save({[id]:entry([row('2026-12-18',6)],{received:preClose})},{checkedAt:preClose});
  assert.equal((await read('2026-12-21T21:01:00Z')).indicatorStatus[id].awaiting,null);
  for(const [stamp,expected] of [['2026-12-21T20:59:59Z','2026-12-18'],['2026-12-21T21:00:00Z','2026-12-21'],
      ['2026-07-13T20:00:00Z','2026-07-13']]) {
    save({[id]:entry([],{received:null,error:'network'})},{checkedAt:stamp});
    assert.equal((await read(stamp)).indicatorStatus[id].expectedDate,expected);
  }
});

test('untrusted display records cannot replace DB1 or disclose paths or arbitrary error messages',async t=>{
  const {save,read,history}=fixture(t);
  for(const value of [entry([row('2026-12-22',6)]),entry([row('2026-12-18','bad')]),
    entry([row('2026-12-18',7),row('2026-12-18',8)]),entry([row('2026-12-17',9)],{received:'2026-12-22T05:35:01Z'}),
    entry([row('2026-12-21',11)],{error:'private-message'})]) {
    save({[id]:value,'FRED.OTHER':entry([row('2026-12-17',1)])});
    const data=await read();
    assert.equal(data.indicatorStatus[id].error,'invalid');
    assert.deepEqual(data.indicators[id].map(p=>p.value),[3]);
    assert.doesNotMatch(JSON.stringify(data),/private-message|FRED.OTHER|display-fred-/);
  }
  rmSync(history);
  assert.equal((await read()).indicatorStatus[id].error,'missing');
  symlinkSync('history.json',history);
  assert.equal((await read()).indicatorStatus[id].error,'invalid');
});
