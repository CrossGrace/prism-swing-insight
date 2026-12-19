import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {readBalance,history,accountResponse} from '../server/handlers/kis-account.mjs';
import {accountPanel} from '../dashboard/swing/gui/account.mjs';

const env = {KIS_CANO:'12345678',KIS_ACNT_PRDT_CD:'01',KIS_APP_KEY:'fixture',
  KIS_APP_SECRET:'fixture',KIS_ACCESS_TOKEN:'fixture'};
const ticker = '010060';
const stock = {pdno:ticker,hldg_qty:'2',evlu_amt:'3000',ord_psbl_qty:'1',evlu_pfls_rt:'-2.3'};
const balance = {rt_cd:'0',output1:[stock],output2:[{tot_evlu_amt:'10000',dnca_tot_amt:'6000'}]};
const page = (body, tr_cont='D') => Response.json(body,{headers:{tr_cont}});

test('real read-only URLs, full pagination, independent cash quote and isolated history', async t => {
  const dir = mkdtempSync(join(tmpdir(),'prism-kis-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const calls = [];
  const result = await readBalance(env,ticker,async (url,opts) => {
    calls.push([url.pathname.split('/').at(-1),opts.headers.tr_id,opts.headers.tr_cont,url.searchParams.get('CTX_AREA_NK100')]);
    if (calls.length === 1) return page({...balance,ctx_area_fk100:'',ctx_area_nk100:'next'},'F');
    if (calls.length === 2) return page({...balance,output1:[{...stock,pdno:'010120',evlu_amt:'1000'}]},'E');
    return page({rt_cd:'0',output:{ord_psbl_cash:'4200'}});
  });
  assert.deepEqual(calls,[['inquire-balance','TTTC8434R','',''],['inquire-balance','TTTC8434R','N','next'],
    ['inquire-psbl-order','TTTC8908R','',null]]);
  assert.deepEqual(result.positions.map(p=>p.weight),[30,10]);
  assert.equal(result.cash,6000);
  assert.equal(result.available,4200);
  assert.equal(result.positions[0].avg,null);
  assert.equal(result.positions[0].rate,-2.3);
  assert.doesNotMatch(JSON.stringify(result),/12345678|fixture/);
  history(env,{...result,captured:'2020-01-01T00:00:00.000Z',positions:[]},dir);
  const rows = history(env,result,dir);
  assert.equal(rows.length,2);
  assert.deepEqual(rows[0],result);
  assert.deepEqual(history({...env,KIS_ACNT_PRDT_CD:'02'},null,dir),[]);
});

test('malformed, duplicate, incomplete or inconsistent balances cannot become flat snapshots',async () => {
  for (const response of [()=>page({...balance,output1:null}),()=>page({...balance,output1:[stock,stock]}),
    ()=>page({...balance,output1:[{...stock,hldg_qty:''}]}),()=>page(balance,'M'),()=>Response.json(balance),
    ()=>page({...balance,rt_cd:'1'}),()=>page({...balance,output2:[]})])
    await assert.rejects(readBalance(env,ticker,response));
  let i = 0;
  await assert.rejects(readBalance(env,ticker,()=>++i===1
    ? page({...balance,ctx_area_fk100:'a',ctx_area_nk100:'b'},'M')
    : page({...balance,output2:[{dnca_tot_amt:'1',tot_evlu_amt:'1'}]})),/changed/);
});

test('no inferred buying power or percentage with unknown quote or zero equity',async () => {
  const result = await readBalance(env,ticker,(_,opts)=>opts.headers.tr_id==='TTTC8434R'
    ? page({...balance,output2:[{tot_evlu_amt:'0',dnca_tot_amt:'0'}]}) : page({rt_cd:'1'}));
  assert.equal(result.available,null);
  assert.equal(result.positions[0].weight,null);
});

test('only opted-in same-origin direct loopback can request data',async () => {
  const url = new URL('http://localhost/?ticker='+ticker);
  const req = {method:'POST',headers:{host:'localhost',origin:url.origin,'sec-fetch-site':'same-origin',
    'x-prism-account':'read'},socket:{remoteAddress:'127.0.0.1'}};
  assert.equal((await accountResponse(req,url,env))[0],503);
  for (const changes of [{method:'GET'},{socket:{remoteAddress:'192.168.0.1'}},
    {headers:{...req.headers,'x-forwarded-for':'127.0.0.1'}},{headers:{...req.headers,origin:'https://example.org'}}])
    assert.equal((await accountResponse({...req,...changes},url,env))[0],403);
});

test('panel compares paper shares only against fresh confirmed balances', async t => {
  const texts = [];
  const add = (_,tag,text) => { texts.push(text); return {replaceChildren(){},setAttribute(){}}; };
  let click, fresh = true;
  const snapshot = await readBalance(env,ticker,()=>page(balance));
  t.mock.method(globalThis,'fetch',async ()=>Response.json({fresh,rows:[snapshot]}));
  accountPanel({view:'live-policy',ticker,close:{shares:3,date:'2026-12-01',stockValue:4500,equity:10000}},
    {add,panel:add,button:(_,label,fn)=>{click=fn;return {};}});
  await click();
  assert.match(texts.join(' '),/실계좌 2주.*모의.*3주.*-1주.*-15%p/);
  assert.ok(texts.includes('30%'));
  texts.length = 0;
  fresh = false;
  await click();
  assert.match(texts.join(' '),/마지막 저장 잔고/);
  assert.doesNotMatch(texts.join(' '),/실계좌 2주/);
});
