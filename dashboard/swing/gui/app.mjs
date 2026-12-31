import {renderStatus} from './watch-view.mjs';
import {renderDecision} from './oci-view.mjs';
import {mountHealth} from './health.mjs';
import {movedTo,selectionLoader} from './model.mjs';

const $=selector=>document.querySelector(selector);
const content=$('#content');
function add(parent, tag, text, className) {
  const el=document.createElement(tag);
  if(text!=null) el.textContent=text;
  if(className) el.className=className;
  parent.append(el);
  return el;
}
function panel(title) {
  const el=add(content,'section');
  add(el,'h2',title);
  return el;
}
function button(parent, label, click) {
  const el=add(parent,'button',label);
  el.type='button';
  el.onclick=click;
  return el;
}
const ui={add,panel,button,content};

const pages={'live-status':'현황',symbol:'종목','agentic-decision':'AI 판단','market-intelligence':'시황',research:'연구','policy-report':'정책 비교 리포트','policy-exams':'모의고사 성적표',hybrid:'H1 하이브리드 전략'};
const views={'live-status':renderStatus,'agentic-decision':renderDecision};
// Two thirds of the code belong to these pages. The first view does not wait for them, they are fetched behind it.
const files={symbol:()=>Promise.all([import('./symbol-view.mjs'),import('./chart.mjs'),import('./indicators.mjs')]).then(([file])=>file),
  'market-intelligence':()=>import('./mi-view.mjs'),research:()=>import('./research-view.mjs'),
  'policy-report':()=>import('./report-view.mjs'),'policy-exams':()=>import('./exam-view.mjs'),
  hybrid:()=>import('./hybrid-view.mjs')};
// Not operated any more. Its saved results open from an old bookmark, on the research page only.
// Once it is on the watchlist again, or has left it, it is a stock like the others.
const retired=[{ticker:'010120',name:'LS ELECTRIC',retired:true}];
// Taken off the watchlist: on no list, but every page of it opens with the day it left.
let left=[];
let symbols=[{ticker:'010060',name:'OCI홀딩스'}], listed=false, reads=0, ticker='010060', turn=0, observer;

const load=selectionLoader(data=>{
  content.replaceChildren();
  const gone=leftNote(data.ticker);
  observer=views[data.view](gone?{...data,left:gone.left}:data,{...ui,refresh:open});
},reason=>{
  content.textContent=reason==='auth'?'접근 권한과 로그인을 확인하십시오.':'자료를 읽지 못했습니다. 저장 자료와 연결 상태를 확인하십시오.';
});

function leftNote(code) {
  const gone=left.find(row=>row.ticker===code);
  if(gone) add(content,'p',gone.name+' · '+gone.left+'에 관심종목에서 뺐습니다. 기록은 그날까지입니다.','left-note');
  return gone;
}

async function readSymbols() {
  // A slow older answer must not replace what a newer one said.
  const state=$('#watch-state'), mine=++reads;
  try {
    const response=await fetch('/api/gui/v1/watchlist',{method:'GET',credentials:'same-origin',cache:'no-store',redirect:'error'});
    if(!response.ok) throw Error('watchlist');
    const {items,left:gone}=await response.json();
    if(mine!==reads) return;
    const rows=items.filter(row=>/^[0-9]{6}$/.test(row.ticker) && typeof row.name==='string');
    // The account symbol stays first in every row of buttons.
    const next=[...symbols.filter(row=>row.ticker==='010060'),...rows.filter(row=>row.ticker!=='010060')];
    if(JSON.stringify(next)!==JSON.stringify(symbols)) symbols=next;
    left=gone??[];
    listed=true;
    state.textContent='';
  } catch { if(mine===reads) state.textContent='관심종목 목록을 읽지 못했습니다. 잠시 후 다시 여십시오.'; }
}

function symbolTabs(page) {
  const box=$('#symbol-tabs');
  box.replaceChildren();
  for(const row of symbols) {
    const link=add(box,'a',row.name);
    link.href='#/'+page+'/'+row.ticker;
    link.setAttribute('aria-current',String(row.ticker===ticker));
  }
}

async function open() {
  const moved=movedTo(location.hash);
  if(moved) history.replaceState(null,'',moved);
  // Fragments are invisible to the HTTP server. Keep the bookmark of the older research pages verbatim.
  if(/^#(?:dashboard|applied|editor|results|research|intelligence|market-intelligence|agentic-decision|paper-trading)(?:\/|$)/.test(location.hash))
    return location.replace('/index.html'+location.hash);
  const [,view,code,mode='price']=location.hash.match(/^#\/([a-z-]+)(?:\/([0-9]{6}))?(?:\/(price|paper|live))?$/)??[];
  const page=Object.hasOwn(pages,view)?view:'live-status', current=++turn;
  observer?.disconnect();
  observer=null;
  load.cancel();
  document.title='PRISM · '+pages[page];
  $('h1').textContent=pages[page];
  content.textContent='저장 자료를 읽고 있습니다.';
  const shared=['live-status','market-intelligence'].includes(page), report=['policy-report','policy-exams','hybrid'].includes(page);
  $('#symbol-tabs').hidden=shared || report || page==='symbol';
  const links=()=>{
    for(const link of document.querySelectorAll('[data-tab-id]')) {
      const id=link.dataset.tabId;
      link.setAttribute('aria-current',id===(report?'research':page)?'page':'false');
      link.href='#/'+id+(id==='live-status' || id==='market-intelligence'?'':'/'+ticker);
    }
  };
  links();
  const waiting=Promise.resolve(files[page]?.() ?? {}).catch(()=>null);
  const screen=async()=>{
    const file=await waiting;
    if(current===turn && !file) content.textContent='화면 파일을 읽지 못했습니다. 새로고침한 뒤 다시 여십시오.';
    return current===turn && file;
  };
  // Opened from the research page. They do not need the watchlist, so they do not wait for the list of symbols either.
  if(report) {
    const file=await screen();
    if(!file) return;
    await file.loadStyle();
    if(current!==turn) return;
    content.replaceChildren();
    observer=(file.renderHybrid??file.renderExams??file.renderReport)(ui,ticker);
    return;
  }
  if(shared) {
    const file=await screen();
    if(!file) return;
    if(file.renderMarket) views[page]=file.renderMarket;
    return load({view:page});
  }
  // The list rarely changes. After the first answer a page opens at once and the list is refreshed behind it.
  const chosen=row=>row.ticker===code, before=symbols, reading=readSymbols();
  const known=()=>[...symbols,...left].find(chosen), old=()=>page==='research' && !known()?retired.find(chosen):null;
  const lost=()=>{
    if(!code || old() || known()) return false;
    observer?.disconnect();
    observer=null;
    load.cancel();
    $('#symbol-tabs').hidden=true;
    content.textContent='선택한 종목을 찾을 수 없습니다. 관심종목 등록 상태를 확인하십시오.';
    return true;
  };
  if(!listed || code && !old() && !known()) await reading;
  else reading.then(()=>{ if(current===turn && !lost() && symbols!==before && page!=='symbol') symbolTabs(page); });
  if(current!==turn || lost()) return;
  const gone=known()?.left?known():null, past=old();
  // The menu goes on with a stock of the list.
  if(code && !past && !gone) ticker=code;
  links();
  if(page!=='symbol') symbolTabs(page);
  if(page==='agentic-decision') return load({view:page,ticker:gone?.ticker??ticker});
  const file=await screen();
  if(!file) return;
  content.replaceChildren();
  if(gone) leftNote(code);
  if(page==='research' && !past) {
    for(const [id,text] of [['hybrid','네 조각이 무엇이고 어디까지 왔는지, 시험 숫자와 함께 봅니다.'],
      ['policy-exams','방식마다 과거 시험의 성적과 지금 모의투자의 성적을 한 화면에서 봅니다.'],
      ['policy-report','네 방식의 장단점, 그래프, 연구가 어디까지 왔는지 한 화면에서 봅니다.']]) {
      const link=add(content,'a',null,'report-link');
      link.href='#/'+id;
      add(link,'b',pages[id]);
      add(link,'span',text);
    }
  }
  observer=page==='research'?file.renderResearch(ui,past??gone??symbols.find(row=>row.ticker===ticker)):
    file.renderSymbol({add,button},content,{ticker:gone?.ticker??ticker,mode,symbols,navigate:(next,kind)=>{
      location.hash='#/symbol/'+next+(kind==='price'?'':'/'+kind);
    }});
}
window.addEventListener('hashchange',()=>{ window.scrollTo?.(0,0); open(); });
// A page that stays open keeps the files of one version, so the rest is fetched soon and not at the first tap.
open().then(()=>setTimeout(()=>{ for(const file of Object.values(files)) file().catch(()=>{}); },1000).unref?.());
mountHealth(add);
