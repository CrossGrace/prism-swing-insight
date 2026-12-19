function weekStart(date) {
  const day = new Date(date);
  day.setUTCDate(day.getUTCDate() - (day.getUTCDay() + 6) % 7);
  return day.toISOString().slice(0, 10);
}

export function candles(series) {
  const result = [];
  let previous = '';
  for (const [date, bars] of series) {
    if (!/^\d{4}-\d\d-\d\d$/.test(date) || new Date(date).toJSON()?.slice(0, 10) !== date) return [];
    const week = weekStart(date);
    for (const [time, open, high, low, close] of bars) {
      const key = date + time;
      if (!/^(?:[01]\d|2[0-3])[0-5]\d00$/.test(time) || key <= previous
          || ![open, high, low, close].every(Number.isFinite) || low <= 0
          || low > Math.min(open, close) || high < Math.max(open, close)) return [];
      previous = key;
      result.push({key, date, week, open, high, low, close});
    }
  }
  return result;
}

export function groupBars(minutes, frame) {
  if (frame === 'key') return minutes;
  const groups = [];
  for (const bar of minutes) {
    const last = groups.at(-1);
    if (last?.[frame] !== bar[frame]) groups.push({...bar});
    else {
      last.high = Math.max(last.high, bar.high);
      last.low = Math.min(last.low, bar.low);
      last.close = bar.close;
    }
  }
  return groups;
}

export function eventKey(row) {
  if (row.kind === 'exit') return row.exitDate + String(row.exit);
  // Opening orders have no submission time. Mark activation only, never fillTime.
  if (row.kind === 'order' && !row.time && Number.isInteger(row.activeMinute)
      && row.activeMinute >= 0 && row.activeMinute < 1440) {
    const pad = n => String(n).padStart(2, '0');
    return row.date + pad(Math.floor(row.activeMinute / 60)) + pad(row.activeMinute % 60) + '00';
  }
  return row.date + String(row.time);
}

export function selectionLoader(render, fail, request = fetch) {
  let current;
  return async params => {
    current?.abort();
    const controller = current = new AbortController();
    try {
      const response = await request('/api/gui/v1/snapshot?' + new URLSearchParams(params),
        {method: 'GET', signal: controller.signal, credentials: 'same-origin', redirect: 'error', cache: 'no-store'});
      if ([401, 403].includes(response.status) || response.headers.get('content-type')?.includes('text/html'))
        throw Error('auth');
      if (!response.ok) throw Error('not-ready');
      const data = await response.json();
      if (data.ticker !== params.ticker || data.view !== params.view || params.run && data.selected !== params.run)
        throw Error('mismatch');
      if (controller === current) render(data);
    } catch (error) {
      if (controller === current) fail(error.message);
    }
  };
}

// A display record only. Orders, exits and planned quantities are never fills.
export function fillTotals(fills) {
  if (!Array.isArray(fills)) return null;
  const totals = {buy:{shares:0,amount:0},sell:{shares:0,amount:0}};
  for (const f of fills) {
    if (!Object.hasOwn(totals,f.side) || !Number.isSafeInteger(f.shares) || f.shares<=0 ||
        !Number.isFinite(f.price) || f.price<=0) return null;
    totals[f.side].shares += f.shares;
    totals[f.side].amount += Number.isFinite(f.amount) ? f.amount : f.price*f.shares;
  }
  return totals;
}

export function paperRuns(data) {
  const {study,pattern,prices=[]} = data.oci ?? {};
  if (!study) {
    const minutes=candles(data.series ?? []);
    const daily=groupBars(minutes,'date');
    const curve=data.capital>0 ? (data.daily ?? []).map(({date,equity})=>({
      date,net:Number.isFinite(equity) ? (equity/data.capital-1)*100 : null,
    })) : [];
    return data.runs.map(run=>run.id!==data.selected ? run : {...run, prices:daily, minutes, fills:data.fills, exits:data.exits, curve,
      source:'저장 원장 · 누적 그래프는 일별 평가액, 목록 수익률은 저장된 요약 기준입니다.'});
  }
  const runs=[];
  for (const [id,name] of [['base','고정 포인트 B'],['trial','포인트 B + Luna']]) {
    const fills=study.days.flatMap(d=>d[id==='base'?'baseFills':'fills'].map(f=>({
      date:d.date,time:/^\d\d:\d\d$/.test(f.time) ? f.time.replace(':','')+'00' : null,
      side:f.side,price:f.price,shares:f.qty,reason:f.reason??null,
    })));
    runs.push({id,name,...study.scenarios.normal[id],prices,fills,
      curve:[{date:study.from,net:0},...study.days.map(d=>({date:d.date,net:d[id]}))],
      source:'저장된 모의 체결 · 기본 비용 반영'});
  }
  if (pattern) for (const [id,name] of Object.entries(patternNames)) {
    if (id==='base') continue;
    runs.push({id,name,...pattern.scenarios.normal[id],prices,...pattern.ledgers?.[id],
      source:'저장된 청산 내역과 대조한 재생 결과 · 기본 비용 반영'});
  }
  return runs.map(run=>({...run,start:study.from,end:study.to}));
}

export const patternNames={base:'고정 포인트 B',drop:'급락 폭',pattern:'유사 패턴',rebound:'반등 확인',flow:'거래량·약세 회피'};

// Point B starts flat and has one position at a time. Match the entire sequence
// before attaching results. Imported runs may have parallel positions or gaps.
export function journalGroups(run) {
  const {fills,settlements,exits}=run;
  if (!fills?.length) return [];
  const byDate=()=>Array.from(Map.groupBy(fills,f=>f.date).values(),rows=>({rows,dayOnly:true})).reverse();
  if (!Array.isArray(settlements)) {
    if (fills.some(f=>f.campaignId==null || f.campaignId==='')) return byDate();
    const closed=Map.groupBy(exits??[],e=>e.id);
    return Array.from(Map.groupBy(fills,f=>f.campaignId),([id,rows])=>{
      const matches=closed.get(id);
      const exit=matches?.length===1 ? matches[0] : null;
      const sells=rows.filter(f=>f.side==='sell');
      const totals=fillTotals(rows);
      const last=rows.at(-1);
      const settled=exit && last.side==='sell' && exit.exitDate===last.date && exit.exit===last.time &&
        totals && totals.buy.shares===exit.shares && totals.sell.shares===exit.shares;
      return {rows,closed:Boolean(settled),net:settled?exit.net:null,
        pnl:settled && sells.every(f=>Number.isFinite(f.realizedPnl))
          ? sells.reduce((v,f)=>v+f.realizedPnl,0) : null};
    }).reverse();
  }
  const groups=[];
  let held=0,closed=0;
  for (const f of fills) {
    if (!Number.isSafeInteger(f.shares) || f.shares<=0 || !['buy','sell'].includes(f.side)) return byDate();
    if (!held) groups.push({rows:[],balances:[]});
    const group=groups.at(-1);
    held+=f.side==='buy'?f.shares:-f.shares;
    if (held<0) return byDate();
    group.rows.push(f);
    group.balances.push(held);
    if (!held) {
      const trade=settlements[closed++];
      if (!trade || trade.opened!==group.rows[0].date || trade.closed!==f.date) return byDate();
      Object.assign(group,{closed:true,pnl:trade.pnl,net:trade.net});
    }
  }
  return closed===settlements.length ? groups.reverse() : byDate();
}

// Group only observed sessions. Keep an exact date lookup so a holiday or a
// missing session cannot acquire a fill from another day in the same week.
export function chartFrames(prices) {
  const days=prices.map(r=>({...r,week:weekStart(r.date)}));
  const weeks=groupBars(days,'week');
  const byDate=new Map(days.map(r=>[r.date,r.week]));
  const levels=[{frame:'week',size:Infinity},{frame:'date',size:Infinity}];
  for (const size of [24,8,3]) if (size<days.length) levels.push({frame:'date',size});
  for (const size of [Infinity,120,45,15,5]) levels.push({frame:'key',size});
  return {weeks,byDate,levels};
}

export function chartWindow(rows,size,anchor,ratio=.5) {
  const count=Math.min(rows.length,size);
  const start=Math.max(0,Math.min(rows.length-count,anchor-Math.round(ratio*(count-1))));
  return {start,visible:rows.slice(start,start+count)};
}
