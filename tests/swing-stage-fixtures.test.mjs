import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {attachLive} from '../server/handlers/live-run.mjs';
import {liveView} from '../dashboard/swing/gui/model.mjs';
import {renderStatus} from '../dashboard/swing/gui/watch-view.mjs';
import {documentStub,globals,page} from './fixtures/fake-dom.mjs';

const cwd=fileURLToPath(new URL('../',import.meta.url));
const at='2026-12-23T16:00:00+09:00', now=Date.parse(at);

test('synthetic scenarios pass the live projection and render the real read-only panel',async t=>{
  globals(t,{document:documentStub({hidden:true}),location:{hostname:'127.0.0.1',hash:'#/live-status'},fetch:async()=>{throw Error('offline');}});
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
    const ui=page(), observer=renderStatus(body,ui);
    const panelNode=ui.content.children[0];
    assert.equal(panelNode.className,'run-panel');
    assert.match(panelNode.textContent,new RegExp(label));
    assert.match(panelNode.textContent,held?/2주/:/보유한 주식이 없습니다/);
    if(scenario==='halted') assert.match(panelNode.textContent,/정지 사유.*비상 정지/s);
    if(scenario==='closed') assert.match(panelNode.textContent,/미체결 주문.*없음/s);
    assert.equal(panelNode.all().filter(e=>['button','input','select','form'].includes(e.tag)).length,0);
    assert.ok(panelNode.all().every(e=>e.tag!=='a' || e.href==='#/agentic-decision/010060'));
    observer.disconnect();
  }
});
