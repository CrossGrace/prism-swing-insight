import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {Element,documentStub,globals,page,settle} from './fixtures/fake-dom.mjs';
import {ranks,renderReport,topicRows} from '../dashboard/swing/gui/report-view.mjs';
import {report} from '../dashboard/swing/gui/report-data.mjs';
import {answers,doing,limits,measures,policies} from '../dashboard/swing/gui/report-text.mjs';
import {studies} from '../dashboard/swing/gui/research-notes.mjs';

const ids=policies.map(policy=>policy.id);
function draw(t) {
  globals(t,{document:documentStub()});
  const ui=page();
  renderReport(ui,'010060');
  const all=tag=>ui.content.all().filter(el=>el.tag===tag), press=text=>all('button').find(el=>el.textContent.trim()===text).onclick();
  return {content:ui.content,all,press,group:row=>press(row.name),named:name=>ui.content.all().filter(el=>el.className===name)};
}
const lines=group=>Object.fromEntries(Object.entries(report.lines).map(([id,line])=>[id,line[group]]));

test('the first view does not import the files of the report, and nothing on the page is fetched',()=>{
  const read=name=>readFileSync(new URL('../dashboard/swing/gui/'+name,import.meta.url),'utf8');
  assert.match(read('app.mjs'),/import\('\.\/report-view\.mjs'\)/);
  for(const name of ['index.html','research-view.mjs','watch-view.mjs']) assert.doesNotMatch(read(name),/report-(?:view|charts|data|text)|report\.css/);
  assert.doesNotMatch(read('app.mjs'),/from '\.\/report-|report\.css/);
  assert.doesNotMatch(read('report-view.mjs'),/\bfetch\(/);
});

test('the address opens the report under 연구, and the 연구 page leads to it',async t=>{
  const nodes=Object.fromEntries(['h1','#content','#symbol-tabs','#watch-state'].map(key=>[key,new Element(key)]));
  const tabs=['live-status','symbol','agentic-decision','market-intelligence','research'].map(tabId=>Object.assign(new Element('a'),{dataset:{tabId}}));
  const styles=[], sent=[], location={hash:'#/policy-report',hostname:'127.0.0.1',replace(){}};
  let change;
  globals(t,{location,history:{replaceState(){}},window:{addEventListener(_,fn) { change=fn; }},
    document:documentStub({querySelector:key=>nodes[key]??(styles.length && key.includes('report.css')?styles[0]:null),querySelectorAll:()=>tabs,
      head:{append(link) { styles.push(link); link.onload(); }}}),
    fetch:async url=>{ sent.push(url); return url.endsWith('/watchlist')?Response.json({items:[]}):new Response('{}',{status:503}); }});
  await import('../dashboard/swing/gui/app.mjs');
  await settle();
  await settle();
  const current=()=>tabs.filter(tab=>tab.attrs['aria-current']==='page').map(tab=>tab.dataset.tabId);
  // Straight from a bookmark.
  assert.equal(nodes.h1.textContent,'정책 비교 리포트');
  assert.equal(document.title,'PRISM · 정책 비교 리포트');
  assert.deepEqual(current(),['research']);
  assert.equal(nodes['#symbol-tabs'].hidden,true);
  assert.match(nodes['#content'].textContent,/한눈에 비교.*장단점.*그래프.*연구 현황.*읽는 법과 한계/s);
  assert.equal(sent.filter(url=>/snapshot|watchlist/.test(url)).length,0);
  const link=()=>nodes['#content'].all().find(el=>el.className==='report-link');
  const go=async hash=>{ location.hash=hash; change(); await settle(); };
  await go(nodes['#content'].all().find(el=>el.tag==='a').href);
  assert.equal(nodes.h1.textContent,'연구');
  assert.equal(link().href,'#/policy-report');
  await go(link().href);
  assert.equal(nodes.h1.textContent,'정책 비교 리포트');
  assert.equal(styles.length,1);
  await go('#/research/010120');
  assert.equal(link(),undefined);
});

test('both groups show all four policies with what speaks for and against them, and no broken value',t=>{
  const {content,group,named,all}=draw(t);
  for(const row of [...report.groups].reverse()) {
    group(row);
    const d=lines(row.id), cards=named('rp-cards')[0].children;
    assert.deepEqual(cards.map(card=>card.attrs['data-policy']),ids);
    policies.forEach((policy,i)=>{
      const text=cards[i].textContent;
      for(const line of [...policy.pros,...policy.cons]) assert.ok(text.includes(line(d)),policy.id);
      assert.ok(policy.pros.length && policy.cons.length && text.includes(policy.name) && text.includes('지금 고르면: '+policy.now));
    });
    assert.ok(content.textContent.includes(row.note));
    assert.doesNotMatch(content.textContent,/undefined|NaN|null|미확인|Infinity/);
    assert.deepEqual(all('button').filter(el=>report.groups.some(one=>one.name===el.textContent) && el.attrs['aria-pressed']==='true').map(el=>el.textContent),[row.name]);
  }
  for(const text of [...limits,...doing.flatMap(row=>[row.name,row.text])]) assert.ok(content.textContent.includes(text));
});

test('best and worst agree with the data, and what reads the same is marked the same',t=>{
  const {group,named}=draw(t);
  for(const {id} of report.groups) {
    group(report.groups.find(row=>row.id===id));
    const d=lines(id), rows=named('rp-matrix')[0].children[1].children;
    assert.equal(rows.length,measures.length);
    measures.forEach((measure,at)=>{
      const cells=rows[at].children.slice(1), marked=kind=>ids.filter((_,i)=>cells[i].className==='is-'+kind);
      if(measure.text) return assert.deepEqual([...marked('best'),...marked('worst')],[]);
      const values=ids.map(policy=>measure.value(d[policy])), low=measure.show(Math.min(...values)), high=measure.show(Math.max(...values));
      const same=text=>ids.filter((_,i)=>measure.show(values[i])===text);
      assert.deepEqual(marked('best'),same(measure.better==='low'?low:high),measure.name);
      assert.deepEqual(marked('worst'),same(measure.better==='low'?high:low),measure.name);
      for(const cell of cells) assert.equal(/가장 (좋|나)/.test(cell.textContent),!!cell.className);
    });
  }
  const measure={value:s=>s.n,show:n=>Math.round(n)+'%',better:'low'}, of=(...list)=>ranks(measure,list.map(n=>({n})));
  assert.deepEqual(of(1.1,0.9,5,3),['best','best','worst',null]);
  assert.deepEqual(of(2,undefined,5,3),['best',null,'worst',null]);
  assert.deepEqual(of(2,2,2),[null,null,null]);
});

test('a measure explains itself on a tap and stays open when the group changes',t=>{
  const {all,press,group}=draw(t), note=()=>all('small').find(el=>el.textContent===measures[0].note);
  assert.equal(note().hidden,true);
  press(measures[0].name);
  assert.equal(note().hidden,false);
  group(report.groups[1]);
  assert.equal(note().hidden,false);
  press(measures[0].name);
  assert.equal(note().hidden,true);
});

test('every topic of the notes has an answer, and the counts add up to all studies',t=>{
  const topics=new Set(studies.map(study=>study.topic));
  assert.deepEqual([...topics].filter(topic=>!answers.some(row=>row.topic===topic)),[]);
  const {named}=draw(t), items=named('rp-answers')[0].children;
  assert.equal(items.length,answers.length);
  let sum=0;
  items.forEach((item,i)=>{
    const more=item.children.find(el=>el.tag==='details'), n=Number(more.textContent.match(/(\d+)건 보기/)[1]);
    more.ontoggle();
    const list=more.children[1].children;
    assert.equal(list.length,n);
    assert.ok(item.textContent.includes(answers[i].answer) && list.every(el=>el.className==='' && el.attrs['data-verdict']));
    assert.doesNotMatch(item.textContent,/방법 확정/);
    sum+=n;
  });
  assert.equal(sum,studies.length);
  // A topic that is new in the notes is not lost.
  const rows=topicRows([...studies,{...studies[0],topic:'새 주제'}]);
  assert.equal(rows.at(-1).topic,'새 주제');
  assert.equal(rows.reduce((n,row)=>n+row.studies.length,0),studies.length+1);
});
