import * as text from './hybrid-text.mjs';
import {studies} from './research-notes.mjs';
import {columns,resultTable,studyCard,verdictName} from './research-record.mjs';
export {loadStyle} from './report-view.mjs';

// This page only composes. Sentences come from hybrid-text.mjs, numbers from the research record.
const readDetails=()=>import('./research-details.mjs').then(file=>file.details);

function picture(add,box) {
  const words=text.design.picture, svg=document.createElementNS('http://www.w3.org/2000/svg','svg'), left=58, right=332;
  const draw=(tag,attrs,label)=>{
    const el=document.createElementNS('http://www.w3.org/2000/svg',tag);
    for(const [name,value] of Object.entries(attrs)) el.setAttribute(name,value);
    if(label) el.textContent=label;
    svg.append(el);
  };
  const level=(y,percent,className)=>{
    draw('line',{x1:left,x2:right,y1:y,y2:y,class:className});
    draw('text',{x:left-8,y:y+5,'text-anchor':'end'},percent);
  };
  const arrow=(x,from,to,className)=>{
    const back=to>from?-6:6;
    draw('path',{d:`M${x} ${from}V${to}M${x-4} ${to+back}L${x} ${to}L${x+4} ${to+back}`,class:className});
  };
  svg.setAttribute('viewBox','0 0 340 300');
  svg.setAttribute('role','img');
  svg.setAttribute('aria-label',words.label);
  draw('rect',{x:left,y:34,width:right-left,height:84,class:'hy-band'});
  level(34,'0%','hy-first');
  draw('text',{x:left,y:24,class:'hy-strong'},words.first);
  [62,90,118].forEach((y,i)=>level(y,'-'+(i+1)+'%','hy-fine'));
  for(const [i,y] of [34,62,90].entries()) {
    arrow(76+i*24,y+4,y+24,'hy-buy');
    arrow(88+i*24,y+24,y+4,'hy-sell');
  }
  draw('text',{x:172,y:53,class:'hy-strong'},words.band[0]);
  draw('text',{x:172,y:81},words.band[1]);
  arrow(100,124,164,'hy-handover');
  draw('text',{x:114,y:147,class:'hy-strong'},words.handover);
  for(const [y,percent] of [[178,'-7%'],[232,'-14%'],[284,'-20%']]) {
    level(y,percent,'hy-big');
    draw('text',{x:right,y:y-8,'text-anchor':'end'},words.big);
  }
  box.append(svg);
  add(box,'small',words.note);
}

export function renderHybrid(ui,ticker,{rows=studies,read=readDetails}={}) {
  const {add,panel,content}=ui, find=id=>rows.find(study=>study.id===id);
  const head=add(content,'section',null,'rp-head'), top=add(head,'div',null,'rp-top');
  add(top,'a',text.labels.back).href='#/research/'+ticker;
  add(top,'small',text.asOf);
  add(head,'h2',text.headline);
  add(head,'p',text.summary);

  const parts=add(panel(text.titles.parts),'div',null,'hy-parts');
  for(const part of text.parts) {
    const card=add(parts,'article'), line=add(card,'div',null,'rp-card-head');
    add(line,'h3',part.name);
    add(line,'small',part.state,'rp-chip').setAttribute('data-state',part.state);
    add(card,'p',part.what);
    for(const name of ['answer','next']) {
      add(card,'h4',text.labels[name]);
      add(card,'p',part[name]);
    }
  }

  const design=panel(text.titles.design), plan=add(design,'div',null,'hy-plan'), said=add(plan,'div');
  add(said,'h3',text.design.title);
  add(said,'small',text.design.state,'rp-chip').setAttribute('data-state',text.design.state);
  const lines=add(said,'ol',null,'hy-list');
  for(const line of text.design.lines) add(lines,'li',line);
  add(said,'h4',text.labels.result);
  const results=add(said,'ul',null,'hy-list');
  for(const line of text.design.result) add(results,'li',line);
  picture(add,add(plan,'div',null,'hy-picture'));

  const scores=panel(text.titles.scores), waiting=add(scores,'p',text.messages.reading);
  const table=(details,group)=>{
    const lines=group.rows.map(([id,name,baseline])=>({id,name,baseline,study:find(id),row:details[id]?.rows.find(row=>row.name===name)}));
    const found=lines.map(line=>line.row).filter(Boolean);
    // Win rate and count, average win, average loss, payoff. A group of yearly accounts gets the heads of a year.
    const shown=columns(found.length?found:[{}]).slice(0,4);
    add(scores,'h3',group.name);
    add(scores,'p',group.lead);
    resultTable(add,scores,[text.labels.row,...shown.map(([head])=>head),text.labels.verdict],lines.map(({id,name,baseline,study,row})=>({name,tag:id,
      cells:study && row?[...shown.map(([,,value])=>[value(row)]),[baseline?text.labels.baseline:verdictName(study.verdict)]]:[[text.messages.missing,'hy-missing']]})),'study-table');
    add(scores,'small',group.note);
  };
  read().then(details=>{ waiting.remove(); for(const group of text.groups) table(details,group); }).catch(()=>{
    waiting.className='mi-warning';
    waiting.textContent=text.messages.failed;
  });

  const list=(box,tag,items)=>{ const el=add(box,tag,null,'hy-list'); for(const item of items) add(el,'li',item); };
  list(panel(text.titles.useful),'ul',text.useful);
  const next=panel(text.titles.next);
  add(next,'h3',text.labels.order);
  list(next,'ol',text.steps);
  add(next,'h3',text.labels.decide);
  list(next,'ul',text.decisions);
  add(next,'p',text.decideLater);

  const notes=add(panel(text.titles.evidence),'div',null,'note-list');
  for(const id of text.evidence) {
    const study=find(id);
    if(study) studyCard(add,notes,study);
    else add(notes,'p',id+' · '+text.messages.missing);
  }
  return {disconnect() {}};
}
