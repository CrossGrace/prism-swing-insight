import {renderStatus} from './watch-view.mjs';
import {renderSymbol} from './symbol-view.mjs';
import {renderDecision} from './oci-view.mjs';
import {renderMarket} from './mi-view.mjs';
import {renderResearch} from './research-view.mjs';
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

const pages={'live-status':'현황',symbol:'종목','agentic-decision':'AI 판단','market-intelligence':'시황',research:'연구'};
const views={'live-status':renderStatus,'agentic-decision':renderDecision,'market-intelligence':renderMarket};
// Not operated any more. Its saved results open from an old bookmark, on the research page only.
const retired=[{ticker:'010120',name:'LS ELECTRIC'}];
let symbols=[{ticker:'010060',name:'OCI홀딩스'}], ticker='010060', turn=0, observer;

const load=selectionLoader(data=>{
  content.replaceChildren();
  observer=views[data.view](data,{...ui,refresh:open});
},reason=>{
  content.textContent=reason==='auth'?'접근 권한과 로그인을 확인하십시오.':'자료를 읽지 못했습니다. 저장 자료와 연결 상태를 확인하십시오.';
});

async function readSymbols() {
  const state=$('#watch-state');
  try {
    const response=await fetch('/api/gui/v1/watchlist',{method:'GET',credentials:'same-origin',cache:'no-store',redirect:'error'});
    if(!response.ok) throw Error('watchlist');
    const {items}=await response.json();
    const listed=items.filter(row=>/^[0-9]{6}$/.test(row.ticker) && typeof row.name==='string');
    // The account symbol stays first in every row of buttons.
    symbols=[...symbols.filter(row=>row.ticker==='010060'),...listed.filter(row=>row.ticker!=='010060')];
    state.textContent='';
  } catch { state.textContent='관심종목 목록을 읽지 못했습니다. 잠시 후 다시 여십시오.'; }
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
  const shared=['live-status','market-intelligence'].includes(page);
  $('#symbol-tabs').hidden=shared || page==='symbol';
  const links=()=>{
    for(const link of document.querySelectorAll('[data-tab-id]')) {
      const id=link.dataset.tabId;
      link.setAttribute('aria-current',id===page?'page':'false');
      link.href='#/'+id+(id==='live-status' || id==='market-intelligence'?'':'/'+ticker);
    }
  };
  links();
  if(shared) return load({view:page});
  await readSymbols();
  if(current!==turn) return;
  const old=page==='research'?retired.find(row=>row.ticker===code):null;
  if(code && !old && !symbols.some(row=>row.ticker===code)) {
    $('#symbol-tabs').hidden=true;
    content.textContent='선택한 종목을 찾을 수 없습니다. 관심종목 등록 상태를 확인하십시오.';
    return;
  }
  if(code && !old) ticker=code;
  links();
  if(page!=='symbol') symbolTabs(page);
  if(page==='agentic-decision') return load({view:page,ticker});
  content.replaceChildren();
  observer=page==='research'?renderResearch(ui,old??symbols.find(row=>row.ticker===ticker)):
    renderSymbol({add,button},content,{ticker,mode,symbols,navigate:(next,kind)=>{
      location.hash='#/symbol/'+next+(kind==='price'?'':'/'+kind);
    }});
}
window.addEventListener('hashchange',()=>{ window.scrollTo?.(0,0); open(); });
open();
mountHealth(add);
