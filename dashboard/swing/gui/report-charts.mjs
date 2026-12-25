// Pictures of the policy report. Every function draws one figure into `box` and returns it.
// Rows: outcomes, trades and waits take [{id,name,s}] with s = one policy of report-data.mjs; timeline takes [{id,name}];
// pairs takes [{id,name,a,b}] (from and to are the names of a and b); compare takes any [{id,name,…}] with value(row) and show(number).
function figure(ui,box,kind,name) {
  const el=ui.add(box,'figure',null,'rc rc-'+kind);
  el.setAttribute('aria-label',name);
  return el;
}

export function people(ui,box,{id,name,line}) { return figure(ui,box,'people',name); }
export function ladder(ui,box,{id,name,money,falls,stop,mini}) { return figure(ui,box,'ladder',name); }
export function timeline(ui,box,{rows}) { return figure(ui,box,'timeline','언제 파는지'); }
export function outcomes(ui,box,{rows,first,step}) { return figure(ui,box,'outcomes','1년 결과의 분포'); }
export function riskMap(ui,box,{points}) { return figure(ui,box,'risk','위험과 결과'); }
export function sizeCurve(ui,box,{curves}) { return figure(ui,box,'size','넣은 돈과 위험'); }
export function startLines(ui,box,{months,rows,title,zero}) { return figure(ui,box,'starts',title); }
export function paths(ui,box,{id,name,months,bands}) { return figure(ui,box,'paths',name); }
export function trades(ui,box,{rows}) { return figure(ui,box,'trades','거래 한 건'); }
export function waits(ui,box,{rows}) { return figure(ui,box,'waits','첫 매수까지'); }
export function pairs(ui,box,{rows,from,to,unit}) { return figure(ui,box,'pairs',from+' → '+to); }
export function compare(ui,box,{rows,value,show,label}) { return figure(ui,box,'compare',label); }
export function tally(ui,box,{rows}) { return figure(ui,box,'tally','주제별 연구 판정'); }
