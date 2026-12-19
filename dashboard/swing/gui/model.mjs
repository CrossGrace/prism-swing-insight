export function candles(series) {
  const result = [];
  let previous = '';
  for (const [date, bars] of series) {
    if (!/^\d{4}-\d\d-\d\d$/.test(date) || new Date(date).toJSON()?.slice(0, 10) !== date) return [];
    const day = new Date(date);
    day.setUTCDate(day.getUTCDate() - (day.getUTCDay() + 6) % 7);
    for (const [time, open, high, low, close] of bars) {
      const key = date + time;
      if (!/^(?:[01]\d|2[0-3])[0-5]\d00$/.test(time) || key <= previous
          || ![open, high, low, close].every(Number.isFinite) || low <= 0
          || low > Math.min(open, close) || high < Math.max(open, close)) return [];
      previous = key;
      result.push({key, date, week: day.toISOString().slice(0, 10), open, high, low, close});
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

const num = (v,unit='',signed=false) => Number.isFinite(v)
  ? (signed && v>0 ? '+' : '') + v.toLocaleString('ko-KR',{maximumFractionDigits:2}) + unit : '—';
const pct = v => num(v,'%');
const gain = v => num(v,'',true);
const tone = v => v>0 ? 'hts-up' : v<0 ? 'hts-down' : '';
const sum = (rows,key) => rows.every(row=>Number.isFinite(row[key]))
  ? rows.reduce((total,row)=>total+row[key],0) : null;

export function accountPanel({account,ticker,view}, {add,panel,button}) {
  const ready = account?.state === 'mock';
  const now = ready ? account.now : null;
  const box = panel('계좌 잔고');
  box.className = 'hts';
  const name = {'010060':'OCI홀딩스','010120':'LS ELECTRIC'}[ticker] ?? '';
  const head = add(box,'div',null,'hts-head');
  add(head,'strong','MOCK · 국내주식');
  add(head,'span',name+' '+ticker);
  add(head,'span',ready ? now.date+' 마감 기준 · 원' : '저장 기록 기준 · 원');
  const sales = ready ? account.fills.filter(f=>f.side==='sell') : [];
  const realized = ready ? sum(sales,'realized') : null;
  const positions = now?.positions;
  const stock = ready ? sum(positions,'value') : null;
  const profit = ready ? now.equity-account.initial : null;
  const valuation = ready ? sum(positions,'pnl') : null;
  const metrics = add(box,'div',null,'hts-grid');
  function metric(label,value,change=false) {
    const cell = add(metrics,'div');
    add(cell,'span',label);
    add(cell,'b',num(value,'',change),change ? tone(value) : '');
    return cell;
  }
  const asset = metric('총평가자산',now?.equity);
  if (ready) add(asset,'small','누적 '+num(profit,'원',true)+' ('+num(profit/account.initial*100,'%',true)+')');
  metric('예수금',now?.cash);
  metric('주문 가능 금액',now?.available);
  metric('주식 평가액',stock);
  metric('평가손익',valuation,true);
  metric('누적 실현손익',realized,true);
  if (ready && now.equity>0) {
    const share = 100*stock/now.equity;
    const allocation = add(box,'div',null,'hts-allocation');
    add(allocation,'b','주식 '+pct(share));
    const bar = add(allocation,'span');
    add(bar,'i').style.width = Math.min(100,Math.max(0,share))+'%';
    add(allocation,'b','현금 '+pct(now.cash*100/now.equity));
  }
  function table(parent,columns,rows,empty,kind) {
    const wrap = add(parent,'div',null,'hts-scroll '+kind);
    const grid = add(wrap,'table');
    const head = add(add(grid,'thead'),'tr');
    for (const col of columns) add(head,'th',col).setAttribute('scope','col');
    const body = add(grid,'tbody');
    for (const values of rows) {
      const tr = add(body,'tr');
      values.forEach((cell,i)=>{
        const [label,style] = Array.isArray(cell) ? cell : [cell];
        add(tr,'td',label,style).setAttribute('data-label',columns[i]);
      });
    }
    if (!rows.length) add(parent,'p',empty,'hts-empty');
  }
  add(box,'h3','보유잔고'+(ready ? ' · '+positions.length+'종목' : ''));
  const empty = account?.state==='invalid' ? '저장 원장이 일치하지 않아 잔고를 표시할 수 없습니다.'
    : '저장된 Mock 실행이 없습니다. 모의투자에서 실행을 저장하면 잔고와 체결 내역이 표시됩니다.';
  const opened = ready ? account.fills.findLast(f=>f.side==='buy' && f.held===f.shares) : null;
  table(box,['종목명','평가손익','수익률','보유(주)','매도 가능','평균단가','평가단가','매입금액','평가금액','비중','보유 시작일'],
    (positions??[]).map(p=>[name+' '+p.code,[gain(p.pnl),tone(p.pnl)],[num(p.rate,'%',true),tone(p.rate)],
      num(p.shares),num(p.sellable),num(p.avg),num(p.price),num(p.value-p.pnl),pct(p.weight),opened?.date ?? '—']),
    ready ? '마감 시점에 보유한 주식이 없습니다.' : empty,'hts-positions');
  if (ready) add(box,'small','평가손익은 평균 매입단가 기준입니다. 실현손익은 수수료와 세금을 반영합니다.');
  const history = view==='live-status' ? panel('매매 내역') : add(box,'details');
  if (view!=='live-status') add(history,'summary','매매 내역');
  history.className = 'hts hts-history';
  const filters = add(history,'div',null,'hts-filters');
  const result = add(history,'div');
  const tabs = ['전체','매수','매도','일별 잔고'];
  let tab = 0, page = 0;
  const buttons = tabs.map((label,i)=>button(filters,label,()=>{tab=i; page=0; draw();}));
  const date = add(filters,'select');
  date.setAttribute('aria-label','거래일 선택');
  add(date,'option','전체 기간').value='';
  for (const row of ready ? account.daily : []) add(date,'option',row.date).value=row.date;
  date.onchange=()=>{page=0;draw();};
  function draw() {
    buttons.forEach((b,i)=>b.setAttribute('aria-pressed',String(tab===i)));
    result.replaceChildren();
    const daily = tab===3;
    const source = !ready ? [] : daily ? account.daily : [...account.fills].reverse();
    const rows = source.filter(f=>(!date.value || f.date===date.value)
      && (daily || !tab || f.side===(tab===1?'buy':'sell')));
    const size = 12, slice = rows.slice(page*size,(page+1)*size);
    if (ready) {
      const text = [rows.length+'건'];
      if (!daily) {
        for (const [side,label] of [['buy','매수'],['sell','매도']]) {
          const fills = rows.filter(r=>r.side===side);
          if (fills.length) text.push(label+' '+num(sum(fills,'shares'),'주')+' · '+num(sum(fills,'amount'),'원'));
        }
      }
      if (!daily && rows.length) text.push('수수료 '+num(sum(rows,'fee'),'원'),'세금 '+num(sum(rows,'tax'),'원'));
      add(result,'p',text.join('　'),'hts-total');
    }
    const none = ready ? '선택한 조건에 해당하는 기록이 없습니다.' : '조회 가능한 계좌 기록이 없습니다.';
    if (daily) table(result,['거래일','총평가자산','예수금','보유(주)','평가금액','비중'],
      slice.map(r=>[r.date,num(r.equity),num(r.cash),num(r.shares),num(r.value),pct(r.weight)]),none,'hts-days');
    else table(result,['체결 시각(KST)','구분','수량(주)','체결가','체결금액','실현손익','수수료','세금','보유(주)','비중','체결 후 예수금','사유'],
      slice.map(f=>[f.date+' '+f.time.replace(/(..)(..)(..)/,'$1:$2:$3'),
        f.side==='buy'?['매수','hts-up']:['매도','hts-down'],num(f.shares),num(f.price),num(f.amount),
        [gain(f.realized),tone(f.realized)],num(f.fee),num(f.tax),num(f.held),pct(f.weight),num(f.cash),f.reason||'—']),none,'hts-fills');
    if (rows.length>size) {
      const nav=add(result,'div',null,'hts-pages');
      button(nav,'이전',()=>{page--; draw();}).disabled=page===0;
      add(nav,'span',(page+1)+' / '+Math.ceil(rows.length/size));
      button(nav,'다음',()=>{page++; draw();}).disabled=(page+1)*size>=rows.length;
    }
  }
  draw();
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
