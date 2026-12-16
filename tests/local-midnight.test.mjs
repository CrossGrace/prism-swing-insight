import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, readFileSync, writeFileSync, rmSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {prepare, refresh, nextMidnight} from '../deploy/local-midnight.mjs';
import {readReleaseHead, readActiveSha, writeActiveSha} from '../deploy/local-release-manager.mjs';

test('KST midnight boundary, including wake after a missed midnight', () => {
  for (const local of ['00:00:00','09:01:01','23:59:59.999']) {
    assert.equal(nextMidnight(Date.parse('2026-12-15T'+local+'+09:00')),Date.parse('2026-12-15T15:00:00Z'));
  }
});

test('local release-only fetch builds a clean branch and preserves prior routing on failure',async t=>{
  const temp=mkdtempSync(path.join(tmpdir(),'mi-midnight-'));
  t.after(()=>rmSync(temp,{recursive:true,force:true}));
  const root=path.join(temp,'state'), remoteUrl=path.join(temp,'origin');
  const git=(...args)=>execFileSync('git',args,{env:{PATH:process.env.PATH,GIT_CONFIG_GLOBAL:'/dev/null'},
    timeout:5000,stdio:['ignore','pipe','ignore'],encoding:'utf8'}).trim();
  git('init','-b','release',remoteUrl);
  const commit=version=>{
    writeFileSync(path.join(remoteUrl,'index'),version);
    git('-C',remoteUrl,'add','index');
    git('-C',remoteUrl,'-c','user.name=test','-c','user.email=test@example.invalid','commit','-m',version);
    return git('-C',remoteUrl,'rev-parse','HEAD');
  };
  const initial=commit('first');
  const live=path.join(temp,'release');
  git('clone','-b','release',remoteUrl,live);
  const child=()=>({signalCode:null,exitCode:null});
  const first={sha:initial,directory:live,child:child()};
  const state={root,current:first};
  writeActiveSha(root,initial);
  const stopped=[];
  let builds=0;
  const options={head:()=>readReleaseHead(remoteUrl),remoteUrl,build:()=>builds++,health:()=>true};
  const adapters={confirm:async()=>{},prepareNext:args=>prepare(args,options),start:async version=>({...version,child:child()}),
    stop:async proc=>{stopped.push(proc)}};
  assert.equal(await refresh(state,adapters),'unchanged');
  assert.equal(builds,0);
  const second=commit('second');
  git('-C',remoteUrl,'switch','-c','main');
  commit('never-serve-main');
  for(const override of [{head:()=>{throw Error()}},{health:()=>false},{build:()=>{throw Error()}}]){
    assert.equal(await refresh(state,{...adapters,prepareNext:args=>prepare(args,{...options,...override})}),'retained');
    assert.equal(state.current,first);
  }
  assert.equal(await refresh(state,{...adapters,start:async()=>{throw Error('activation')}}),'retained');
  assert.equal(await refresh(state,{...adapters,commit:()=>{throw Error('commit')}}),'retained');
  assert.equal(await refresh(state,{...adapters,confirm:async()=>{throw Error('bad candidate')}}),'retained');
  assert.equal(state.current,first);
  assert.equal(readActiveSha(root),initial);
  assert.ok(!stopped.includes(first.child));
  const task=refresh(state,adapters);
  assert.equal(await refresh(state,adapters),'busy');
  assert.equal(await task,'activated');
  assert.equal(readActiveSha(root),second);
  assert.equal(state.current.sha,second);
  assert.equal(readFileSync(path.join(state.current.directory,'index'),'utf8'),'second');
  assert.ok(stopped.includes(first.child));
  assert.equal(await refresh(state,adapters),'unchanged');
  writeFileSync(path.join(state.current.directory,'index'),'dirty');
  let called=false;
  options.head=()=>{called=true;return second;};
  assert.equal(await refresh(state,adapters),'retained');
  assert.equal(called,false);
});

test('old traffic continues for the whole candidate check, including failed activation', async () => {
  const child = () => ({exitCode:null,signalCode:null});
  const first = {sha:'a'.repeat(40),child:child()};
  const second = {sha:'b'.repeat(40),child:child()};
  const state = {current:first};
  const seen = [];
  const status = await refresh(state, {prepareNext:async()=>second,start:async()=>second,
    confirm:async version=>{seen.push([state.current.sha,version.sha]);throw Error('bad_api');},
    stop:async()=>{},commit:assert.fail});
  assert.equal(status,'retained');
  assert.deepEqual(seen,[[first.sha,second.sha]]);
  assert.equal(state.current,first);
});

test('direct HTML and API probes require the actual child PID and revision', async () => {
  const {confirmServing} = await import('../deploy/local-midnight.mjs');
  const sha = 'd'.repeat(40);
  for (const wrong of ['sha','pid']) {
    const paths = [];
    await assert.rejects(confirmServing({port:39001,child:{pid:77},sha},async url=>{
      const parsed = new URL(url);
      assert.equal(parsed.host,'127.0.0.1:39001');
      paths.push(parsed.pathname);
      const api = paths.length === 2;
      return new Response(api ? '{"recentAvailability":[]}' : 'ready',{headers:{
        'content-type':api?'application/json':'text/html',
        'x-prism-serving-sha':api && wrong==='sha'?'a'.repeat(40):sha,
        'x-prism-process-id':api && wrong==='pid'?'78':'77',
      }});
    }), /wrong_child/);
    assert.deepEqual(paths,['/','/api/market-intelligence']);
  }
});
