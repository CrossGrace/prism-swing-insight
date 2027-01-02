import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {Element,documentStub,globals,page,settle} from './fixtures/fake-dom.mjs';
import * as text from '../dashboard/swing/gui/hybrid-text.mjs';
import {renderHybrid} from '../dashboard/swing/gui/hybrid-view.mjs';
import {studies} from '../dashboard/swing/gui/research-notes.mjs';
import {details} from '../dashboard/swing/gui/research-details.mjs';
import {verdictName} from '../dashboard/swing/gui/research-record.mjs';

const read=name=>readFileSync(new URL('../dashboard/swing/gui/'+name,import.meta.url),'utf8');
async function draw(t,options) {
  const asked=[];
  globals(t,{document:documentStub(),fetch:async url=>{ asked.push(url); throw Error('no reading'); }});
  const ui=page(), view=renderHybrid(ui,'010060',options);
  await settle();
  const all=()=>ui.content.all(), tables=()=>all().filter(el=>el.tag==='table').slice(0,text.groups.length);
  const lines=()=>tables().map(table=>table.all().filter(el=>el.tag==='tr').slice(1).map(line=>line.children.map(cell=>cell.textContent)));
  return {asked,view,content:ui.content,all,tables,lines};
}

test('the conclusion comes first, then the four parts with state, answer and next step',async t=>{
  const {content,all,asked,view}=await draw(t), shown=content.textContent;
  assert.match(content.children[0].textContent,/2027년 1월 2일 기준\s+실전에서 쓸 수 있는 것은 매크로 스윙\(R10\)과, 거기에 돈의 20%를 늘 드는 몫을 더한 H1입니다\. 지금 어느 쪽으로 승인하셨는지는 현황에 나옵니다\..*어느 것도 주문에 연결하지 않았습니다\./s);
  assert.deepEqual(all().filter(el=>el.tag==='h2').slice(1).map(el=>el.textContent),Object.values(text.titles));
  const cards=all().find(el=>el.className==='hy-parts').children;
  assert.deepEqual(cards.map(card=>card.querySelector('h3').textContent),['매크로 스윙','마이크로 스윙','모멘텀 진입','블랙스완 스위치']);
  assert.deepEqual(cards.map(card=>card.querySelector('small').textContent),['실전용','쓰지 않음','기록 중','알림만']);
  text.parts.forEach((part,i)=>{ for(const words of [part.what,part.answer,part.next]) assert.ok(cards[i].textContent.includes(words)); });
  for(const words of [...text.design.lines,...text.design.result,...text.useful,...text.steps,...text.decisions,text.design.state]) assert.ok(shown.includes(words),words);
  // Nothing changes before the user's own approval, and nobody calls the kept part the better way.
  assert.match(shown,/승인을 직접 입력하셔야 실전에 씁니다\. 그 전에는 R10 그대로입니다\.\s*같은 방식의 모의투자\(H1K20\)를 늘 드는 몫만 없는 모의투자\(R10F\)와 견줍니다\. 더 낫다고 확인된 방법이 아닙니다\./);
  assert.deepEqual(asked,[]);
  view.disconnect();
});

test('the picture has a name in Korean and no price',async t=>{
  const {all}=await draw(t), svg=all().find(el=>el.tag==='svg');
  assert.equal(svg.attrs.role,'img');
  assert.match(svg.attrs['aria-label'],/^가격이 내려가는 순서로 그린 그림입니다\./);
  assert.deepEqual(svg.all().filter(el=>el.tag==='text' && /%$/.test(el.textContent)).map(el=>el.textContent),['0%','-1%','-2%','-3%','-7%','-14%','-20%']);
  assert.doesNotMatch(svg.textContent,/원/);
});

test('every number of the tables is the value of the research record',async t=>{
  const {lines,tables}=await draw(t), number=n=>n.toLocaleString('ko-KR',{maximumFractionDigits:2}), signed=n=>(n>0?'+':'')+number(n)+'%';
  const drawn=lines();
  assert.equal(drawn.length,5);
  text.groups.forEach((group,at)=>{
    assert.equal(drawn[at].length,group.rows.length);
    group.rows.forEach(([id,name,baseline],i)=>{
      const row=details[id].rows.find(each=>each.name===name), study=studies.find(each=>each.id===id), [head,...cells]=drawn[at][i];
      assert.ok(row,id+' '+name);
      assert.ok(head.includes(name) && head.includes(id));
      assert.deepEqual(cells,[number(row.winPct)+'% · '+number(row.trades)+(row.unit?'개':'건'),signed(row.avgWinPct),signed(row.avgLossPct),number(row.payoff),baseline?'비교 기준':verdictName(study.verdict)]);
      // The page and its text never repeat a result by hand.
      for(const value of [row.winPct,row.avgWinPct,row.avgLossPct,row.payoff]) if(!Number.isInteger(value))
        for(const file of ['hybrid-view.mjs','hybrid-text.mjs']) assert.ok(!read(file).includes(String(Math.abs(value))),file+' '+value);
    });
  });
  // Yearly accounts are not called trades.
  assert.deepEqual(tables().map(table=>table.all().filter(el=>el.tag==='th')[1].textContent),['승률 · 건수','이익 난 해 · 계좌','승률 · 건수','이익 난 해 · 계좌','이익 난 해 · 계좌']);
});

test('a study or a row that is gone leaves its own line and nothing else breaks',async t=>{
  const gone='기록을 찾지 못했습니다.', {'N1230-7':_,...rest}=details;
  const changed={...rest,'N1230-6':{...details['N1230-6'],rows:details['N1230-6'].rows.slice(2)}};
  let p=await draw(t,{rows:studies.filter(study=>study.id!=='N1230-4'),read:async()=>changed});
  assert.deepEqual(p.lines().map(rows=>rows.map(cells=>cells[1]===gone)),[[true,false,false,false,false,false],[false,false,false,false,false],[true,true],[true,true,false,false,false],[false,false,false,false,false,false]]);
  assert.ok(p.content.textContent.includes('N1230-4 · '+gone));
  p=await draw(t,{rows:[],read:async()=>({})});
  assert.ok(p.lines().flat().every(cells=>cells.length===2 && cells[1]===gone));
  assert.ok(p.content.textContent.includes(text.decideLater));
  p=await draw(t,{read:async()=>{ throw Error('offline'); }});
  assert.match(p.content.textContent,/시험 성적을 읽지 못했습니다\./);
  assert.ok(p.content.textContent.includes(text.decideLater));
});

test('the evidence uses the cards of the research page and opens the full record',async t=>{
  const {all}=await draw(t), cards=all().find(el=>el.className==='note-list').children;
  assert.deepEqual(cards.map(card=>card.textContent.match(/N123[01]-\d+/)[0]),['N1230-1','N1230-2','N1230-3','N1230-4','N1230-6','N1230-7','N1230-8','N1230-9','N1231-1','N1231-2','N1231-3','N1231-4','N1231-5','N1231-6']);
  cards.forEach((card,i)=>{ const study=studies.find(row=>row.id===text.evidence[i]); assert.ok(card.textContent.includes(study.question) && card.textContent.includes(study.conclusion)); });
  const more=cards[4].querySelector('details');
  more.ontoggle();
  await settle();
  assert.ok(more.textContent.includes(details['N1230-6'].why));
  assert.equal(more.all().filter(el=>el.tag==='table').length,1);
});

test('no amount of money, private address or English sentence, and nothing to press or to approve',async t=>{
  const {content,all}=await draw(t), shown=content.textContent+' '+all().map(el=>el.attrs['aria-label']??'').join(' ');
  assert.doesNotMatch(shown,/\d\s*(?:원|주)(?![가-힣])|계좌번호|https?:|\.ts\.net|\b\d{1,3}(?:\.\d{1,3}){3}\b|@/);
  assert.doesNotMatch(shown,/[A-Za-z]{4,}|[A-Za-z]{2,}\s+[A-Za-z]{2,}/);
  assert.doesNotMatch(shown,/undefined|NaN|null|\[object/);
  assert.equal(all().filter(el=>['button','form','input','select'].includes(el.tag)).length,0);
  for(const file of ['hybrid-view.mjs','hybrid-text.mjs']) assert.doesNotMatch(read(file),/\bfetch\(|https?:\/\/(?!www\.w3\.org)/);
});

test('the address opens the page under 연구, and it is the first link there',async t=>{
  const nodes=Object.fromEntries(['h1','#content','#symbol-tabs','#watch-state'].map(key=>[key,new Element(key)]));
  const tabs=['live-status','symbol','agentic-decision','market-intelligence','research'].map(tabId=>Object.assign(new Element('a'),{dataset:{tabId}}));
  const styles=[], sent=[], location={hash:'#/hybrid',hostname:'127.0.0.1',replace(){}};
  let change;
  globals(t,{location,history:{replaceState(){}},window:{addEventListener(_,fn) { change=fn; }},
    document:documentStub({querySelector:key=>nodes[key]??(styles.length && key.includes('report.css')?styles[0]:null),querySelectorAll:()=>tabs,
      head:{append(link) { styles.push(link); link.onload(); }}}),
    fetch:async url=>{ sent.push(url); return url.endsWith('/watchlist')?Response.json({items:[]}):new Response('{}',{status:503}); }});
  await import('../dashboard/swing/gui/app.mjs');
  await settle();
  await settle();
  const opened=()=>{
    assert.deepEqual([nodes.h1.textContent,document.title,nodes['#symbol-tabs'].hidden],['H1 하이브리드 전략','PRISM · H1 하이브리드 전략',true]);
    assert.deepEqual(tabs.filter(tab=>tab.attrs['aria-current']==='page').map(tab=>tab.dataset.tabId),['research']);
    assert.ok(nodes['#content'].textContent.includes(text.headline));
  };
  opened();
  assert.deepEqual(sent.filter(url=>/snapshot|watchlist|policy-lab/.test(url)),[]);
  const go=async hash=>{ location.hash=hash; change(); await settle(); };
  await go(nodes['#content'].querySelector('a').href);
  assert.equal(nodes.h1.textContent,'연구');
  const link=nodes['#content'].all().find(el=>el.className==='report-link');
  assert.match(link.textContent,/^H1 하이브리드 전략\s+네 조각이 무엇이고 어디까지 왔는지, 시험 숫자와 함께 봅니다\.$/);
  await go(link.href);
  opened();
  assert.equal(styles.length,1);
  assert.doesNotMatch(read('app.mjs'),/from '\.\/hybrid-/);
});
