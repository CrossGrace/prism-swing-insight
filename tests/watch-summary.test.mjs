import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,mkdirSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {watchSummary} from '../server/handlers/watch-summary.mjs';

test('watch records are scoped, partial ledgers never expose final returns',async t=>{
  const root=mkdtempSync(join(tmpdir(),'watch-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const ticker='005850';
  mkdirSync(join(root,ticker));
  const save=(key,row)=>writeFileSync(join(root,ticker,key+'.json'),JSON.stringify({ticker,decisionEligible:false,...row}));
  save('company',{sections:[{id:'company',summary:'test',sources:[{url:'file:///hidden'}]}],thread:'private'});
  const row={mode:'PRICE_ONLY_RESEARCH',status:'COMPLETE',version:1,completed:65,expected:66,
    execution:'krx-equities-v1',normal:{fixed:{net:2},candidate:{net:3}},stress:{fixed:{},candidate:{}}};
  save('simulation',row);
  const get=()=>watchSummary(root,ticker,'market-intelligence');
  const first=await get();
  assert.equal(first.simulation,null);
  assert.equal(first.company.sections[0].sources.length,0);
  assert.ok(!JSON.stringify(first).includes('private'));
  assert.equal((await watchSummary(root,ticker,'paper-policy')).company,null);
  save('simulation',{...row,completed:66});
  assert.equal((await get()).simulation.normal.fixed.net,2);
  save('simulation',{...row,ticker:'010060',completed:66});
  assert.equal((await get()).simulation,null);
  assert.equal(await watchSummary(root,'../bad','paper-policy'),null);
});
