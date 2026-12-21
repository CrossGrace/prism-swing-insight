import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,writeFileSync,rmSync,unlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {company} from '../tools/watch_company.mjs';
import {publicProfile} from '../tools/watch_company_profile.mjs';

const ids=['company','markets','sector','policy'];
const source={date:'2026-12-18',url:'https://example.org/sl',title:'SL'};
const day='2026-12-21';
function harness(t) {
  const root=mkdtempSync(join(tmpdir(),'prism-sl-'));
  t.after(()=>rmSync(root,{force:true,recursive:true}));
  const enabled=join(root,'company.enabled');
  writeFileSync(enabled,'',{mode:0o600});
  let calls=0;
  const input={
    root,clock:()=>new Date(day+'T08:18:01+09:00'),key:'test-key-never-received-in-body',
    session:()=>({date:day,open:'09:00'}),
    profile:async()=>({profile:{filing:'20261116001175',sources:Array(10).fill(source)},
      sections:ids.map(id=>({id,summary:'SL',sources:[source]}))}),
    fetcher:async(url,opts)=>{
      calls++;
      assert.equal(url,'https://api.perplexity.ai/v1/agent');
      const prompt=JSON.parse(opts.body).input;
      assert.match(prompt,/005850/);
      assert.doesNotMatch(prompt,/010060|010120/);
      return reply();
    }
  };
  return {input,calls:()=>calls,enabled,root};
}
function reply({missing='',date='2026-12-18',published_at}={}) {
  const summaries=Object.fromEntries(ids.map(id=>[id,id===missing ?
    {summary:'',source_ids:[]}:{summary:'Test '+id,source_ids:[1]}]));
  return Response.json({status:'completed',output:[
    {type:'search_results',results:[{...source,id:1,date,published_at}]},
    {type:'message',content:[{type:'output_text',text:JSON.stringify(summaries)}]}
  ]});
}
test('public profile needs the right jurisdiction and issuer',async()=>{
  await assert.rejects(publicProfile(async()=>new Response('<p>010060 OCI</p>'.repeat(20),
    {headers:{'content-type':'text/html'}})),/PUBLIC_FILING_MISMATCH/);
});
test('public init and two refresh attempts make exactly one provider request',async t=>{
  const {input,calls,root}=harness(t);
  await company('init',input);
  const when=()=>new Date(day+'T08:19:00+09:00');
  assert.equal((await company('refresh',{...input,clock:when})).status,'COMPLETE');
  assert.equal((await company('refresh',input)).phase,'preopen');
  await company('init',input);
  const saved=JSON.parse(readFileSync(join(root,'company.json')));
  assert.equal(saved.decisionEligible,false);
  assert.deepEqual(saved.sections.map(s=>s.id),ids);
  assert.equal(saved.provider,'Perplexity');
  assert.deepEqual(saved.profile.sections.map(s=>s.id),ids);
  assert.equal(calls(),1);
});
test('absence of approval, holidays and time boundaries never call provider',async t=>{
  const {input,calls,enabled}=harness(t);
  await company('init',input);
  for(const time of ['08:17:59','08:30:00','09:01:00'])
    await assert.rejects(company('refresh',{...input,clock:()=>new Date(day+'T'+time+'+09:00')}),/OUTSIDE_WINDOW/);
  assert.equal((await company('refresh',{...input,session:()=>null})).status,'CLOSED');
  unlinkSync(enabled);
  assert.equal((await company('refresh',input)).status,'DISABLED');
  assert.equal(calls(),0);
});
test('unknown provider result is never repurchased',async t=>{
  const {input,calls}=harness(t);
  await company('init',input);
  await assert.rejects(company('refresh',{...input,fetcher:async()=>{throw Error('timeout');}}),/timeout/);
  await assert.rejects(company('refresh',input),/PAID_RESULT_UNKNOWN/);
  assert.equal((await company('status',input)).status,'PAID_RESULT_UNKNOWN');
  assert.equal(calls(),0);
});
test('stored provider bytes permit crash recovery without a second request',async t=>{
  const {input,calls,root}=harness(t);
  await company('init',input);
  await company('refresh',input);
  unlinkSync(join(root,'company-history',day+'.json'));
  unlinkSync(join(root,'company.json'));
  assert.equal((await company('refresh',input)).status,'COMPLETE');
  assert.equal(calls(),1);
});
test('future sources fail closed without changing the baseline',async t=>{
  const {input,calls}=harness(t);
  await company('init',input);
  await assert.rejects(company('refresh',{...input,fetcher:async()=>reply({date:'2026-12-22'})}));
  await assert.rejects(company('refresh',input));
  assert.equal(calls(),0);
  const status=await company('status',input);
  assert.equal(status.status,'PENDING_REVIEW');
  assert.equal(status.latest.phase,'reference');
});
test('empty section is partial and identified, never retried for a fee',async t=>{
  const {input,calls}=harness(t);
  await company('init',input);
  const r=await company('refresh',{...input,fetcher:async()=>reply({missing:'policy'})});
  assert.equal(r.status,'PARTIAL');
  assert.deepEqual(r.missing,['policy']);
  assert.equal((await company('refresh',input)).status,'PARTIAL');
  assert.equal(calls(),0);
});
test('a post-open recovery cannot backdate readiness to the response time',async t=>{
  const {input,calls,root}=harness(t);
  await company('init',input);
  await company('refresh',input);
  unlinkSync(join(root,'company-history',day+'.json'));
  unlinkSync(join(root,'company.json'));
  const result=await company('refresh',{...input,clock:()=>new Date(day+'T09:01:00+09:00')});
  assert.equal(result.phase,'late');
  assert.equal(calls(),1);
});
test('concurrent refresh cannot double-spend even with the same start time',async t=>{
  const {input,calls}=harness(t);
  await company('init',input);
  const both=await Promise.allSettled([company('refresh',input),company('refresh',input)]);
  assert.equal(calls(),1);
  assert.equal(both.filter(x=>x.status==='fulfilled').length,1);
  assert.match(both.find(x=>x.status==='rejected').reason.message,/PAID_RESULT_UNKNOWN/);
});
