import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {attachLive} from '../server/handlers/live-run.mjs';
import {liveView} from '../dashboard/swing/gui/model.mjs';
import {renderSelections} from '../dashboard/swing/gui/watch-view.mjs';

const cwd=fileURLToPath(new URL('../',import.meta.url));
const at='2026-12-23T16:00:00+09:00', now=Date.parse(at);

class Element {
  constructor(tag) { this.tag=tag; this.children=[]; this.style={}; this.attrs={}; this.dataset={}; this.classList={add(){}}; }
  append(...items) { this.children.push(...items); }
  replaceChildren() { this.children=[]; this.text=''; }
  set textContent(v) { this.replaceChildren(); this.text=v; }
  get textContent() { return (this.text??'')+this.children.map(c=>c.textContent).join(' '); }
  setAttribute(k,v) { this.attrs[k]=v; }
  all() { return [this,...this.children.flatMap(c=>c.all())]; }
}

test('synthetic scenarios pass the live projection and render the real read-only panel',async t=>{
  const oldDocument=Object.getOwnPropertyDescriptor(globalThis,'document');
  const oldLocation=Object.getOwnPropertyDescriptor(globalThis,'location');
  globalThis.document={hidden:true,addEventListener(){},removeEventListener(){}};
  globalThis.location={hostname:'127.0.0.1',hash:'#/live-status'};
  t.after(()=>{
    if(oldDocument) Object.defineProperty(globalThis,'document',oldDocument); else delete globalThis.document;
    if(oldLocation) Object.defineProperty(globalThis,'location',oldLocation); else delete globalThis.location;
  });
  t.mock.method(Date,'now',()=>now);
  for(const [scenario,label,held] of [
    ['before','실전',false],['holding','실전',true],['halted','정지',true],['closed','종료',false]
  ]) {
    const root=mkdtempSync('/tmp/prism-stage-fixture-');
    t.after(()=>rmSync(root,{recursive:true,force:true}));
    execFileSync('python3',['-B','-m','tools.swing_stage_fixtures','--scenario',scenario,'--at',at,root],
      {cwd,env:{PATH:process.env.PATH,PRISM_DISABLE_SIGNAL_PUBLISH:'1',PYTHONDONTWRITEBYTECODE:'1'}});
    const env={PRISM_LIVE_OCI_ROOT:join(root,'practice'),PRISM_FEED_ROOT:join(root,'feed')};
    const body={view:'live-status',live:{items:[]}};
    await attachLive(body,env,true);
    const run=body.live.run, view=liveView(run,now);
    assert.equal(run.status.state,'ok');
    assert.equal(run.preflight.state,'ok');
    assert.equal(run.feed.state,'ok');
    assert.equal(view.mode.label,label);
    assert.match(view.mode.tag,/합성 화면 시험/);
    assert.equal(run.funding?.amount,run.status.capitalCap);
    if(scenario==='closed') {
      assert.match(view.mode.text,/장 마감으로 실행기 종료/);
      assert.match(view.quote.note,/장 마감 · 마지막 체결 15:30/);
      assert.equal(run.evidence.success.feed,run.feed.tradeAt);
    }
    assert.equal(run.status.position.held,held);
    assert.equal(run.status.lastReconcile.ok,true);
    assert.equal(run.preflight.decision,scenario==='halted'?'NO_GO':'GO');
    if(scenario==='closed') {
      assert.equal(run.status.at,'2026-12-23T06:32:00.000Z');
      assert.equal(run.feed.tradeAt,'2026-12-23T06:30:00.000Z');
      assert.equal(run.feed.receivedAt,null);
      assert.equal(run.feed.session.close,'15:30');
      const events=readFileSync(join(root,'practice','2026-12-23','events.jsonl'),'utf8').trim().split('\n').map(JSON.parse);
      assert.equal(events.at(-1).type,'session_end');
      assert.equal(events[0].capitalSource,'USER_CONFIRMED');
      assert.equal(events[0].capitalCap,run.status.capitalCap);
    }
    const rootNode=new Element('main');
    const add=(parent,tag,text,name)=>{
      const el=new Element(tag);
      if(text!=null) el.textContent=text;
      if(name) el.className=name;
      parent.append(el);
      return el;
    };
    const panel=title=>{const box=add(rootNode,'section');add(box,'h2',title);return box;};
    const observer=renderSelections(body,{add,panel,button:(p,label)=>add(p,'button',label)});
    const panelNode=rootNode.children[0];
    assert.equal(panelNode.className,'run-panel');
    assert.match(panelNode.textContent,new RegExp(label));
    assert.match(panelNode.textContent,held?/2주/:/보유 없음/);
    if(scenario==='halted') assert.match(panelNode.textContent,/정지 사유.*비상 정지/s);
    if(scenario==='closed') assert.match(panelNode.textContent,/미체결 주문.*없음/s);
    assert.equal(panelNode.all().filter(e=>['button','input','select','a','form'].includes(e.tag)).length,0);
    observer.disconnect();
  }
});
