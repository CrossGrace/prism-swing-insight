import {callMockTradingApi} from './mock-trading-api.mjs';

// Operation identifiers only. There is no HTTP transport or credential input.
const tr = Object.freeze({
  balance:'TTTC8434R', buyingPower:'TTTC8908R', sellable:'TTTC8408R',
  executions:'TTTC0081R', openOrders:'TTTC0084R', buy:'TTTC0012U', sell:'TTTC0011U',
  amend:'TTTC0013U', cancel:'TTTC0013U',
});
const endpoints = {
  balance:'inquire-balance', buyingPower:'inquire-psbl-order', sellable:'inquire-psbl-sell',
  executions:'inquire-daily-ccld', openOrders:'inquire-psbl-rvsecncl',
  buy:'order-cash', sell:'order-cash', amend:'order-rvsecncl', cancel:'order-rvsecncl',
};
const money = x => Math.round(x * 100) / 100;
const positive = x => Number.isFinite(x) && x > 0 && x <= Number.MAX_SAFE_INTEGER;
const quantity = x => Number.isSafeInteger(x) && x > 0;
function check(ok) {
  if (!ok) throw Error('Mock 주문 또는 잔고 원장이 일치하지 않습니다.');
}

export function mockBroker(ticker, initialCapital = 10_000_000) {
  check(/^\d{6}$/.test(ticker) && quantity(initialCapital));
  const orders = new Map(), fills = [], requests = new Map();
  let cash = initialCapital, shares = 0, avg = 0;
  function limits(except) {
    let available = cash, sellable = shares;
    for (const o of orders.values()) {
      if (o === except || !o.remaining) continue;
      if (o.side === 'buy') available -= o.remaining * o.price;
      else sellable -= o.remaining;
    }
    return {available:money(available),sellable};
  }
  function balance(price) {
    check(!shares || positive(price));
    const value = shares ? money(shares * price) : 0;
    const equity = money(cash + value);
    return {ticker,cash:money(cash),equity,...limits(),positions:shares ? [{
      code:ticker,shares,avg:money(avg),price:money(price),value,sellable:limits().sellable,
      pnl:money(value - shares * avg),rate:(price / avg - 1) * 100,
      weight:equity > 0 ? value / equity * 100 : null,
    }] : []};
  }
  function request({op,id,orderId,price,qty}) {
    check(Object.hasOwn(tr,op));
    const reply = data => ({mode:'mock',trId:tr[op],endpoint:endpoints[op],...data});
    if (op === 'balance') return reply(balance(price));
    if (op === 'buyingPower') return reply({available:limits().available});
    if (op === 'sellable') return reply({sellable:limits().sellable});
    if (op === 'executions') return reply({fills:fills.map(f=>({...f}))});
    if (op === 'openOrders') return reply({orders:[...orders.values()].filter(o=>o.remaining).map(o=>({...o}))});
    check(typeof id === 'string' && id.length > 0);
    const signature = JSON.stringify([op,orderId,price,qty]);
    if (requests.has(id)) {
      check(requests.get(id).signature === signature);
      return requests.get(id).response;
    }
    const old = orders.get(orderId);
    const edit = op === 'cancel' || op === 'amend';
    if (edit) check(old?.remaining > 0);
    else check(!orders.has(id) && orderId === undefined);
    const side = edit ? old.side : op;
    if (op === 'cancel') orders.delete(orderId);
    else {
      check(positive(price) && quantity(qty));
      const {available,sellable} = limits(old);
      check(side === 'buy' ? qty * price <= available + 0.005 : qty <= sellable);
      if (edit) Object.assign(old,{price,remaining:qty});
      else orders.set(id,{orderId:id,side,price,remaining:qty});
    }
    const fields = Object.freeze({
      ...(edit ? {ORGN_ODNO:orderId,RVSE_CNCL_DVSN_CD:op === 'cancel' ? '02' : '01',
        QTY_ALL_ORD_YN:op === 'cancel' ? 'Y' : 'N'} : {PDNO:ticker}),
      ORD_DVSN:'00',ORD_QTY:String(op === 'cancel' ? old.remaining : qty),
      ORD_UNPR:String(op === 'cancel' ? 0 : price),EXCG_ID_DVSN_CD:'KRX',
    });
    const response = Object.freeze(reply({status:'accepted',orderId:edit ? orderId : id,fields}));
    requests.set(id,{signature,response});
    return response;
  }
  // Only the replay engine supplies fills. An acknowledgement never moves shares.
  function fill(orderId, event) {
    const o = orders.get(orderId);
    const {shares:n,price,amount,fee,tax,date,time} = event;
    check(o && quantity(n) && n <= o.remaining && positive(price) && positive(amount)
      && (o.side === 'buy' ? price <= o.price : price >= o.price)
      && Math.abs(price*n - amount) <= 0.005*(n+1)+1e-6
      && [fee,tax].every(x=>Number.isFinite(x) && x>=0));
    const buy = o.side === 'buy';
    const after = money(cash + (buy ? -amount : amount) - fee - tax);
    check(after >= -0.02 && after + 0.02 >= cash - limits(o).available + (buy ? (o.remaining-n)*o.price : 0));
    if (buy) avg = (avg*shares + amount)/(shares+n);
    shares += buy ? n : -n;
    if (!shares) avg = 0;
    // Each ledger component is independently rounded to cents. Reconcile per fill.
    if (event.cash !== undefined) check(Number.isFinite(event.cash) && event.cash >= 0 && Math.abs(after-event.cash) <= 0.021);
    cash = event.cash ?? after;
    o.remaining -= n;
    if (!o.remaining) orders.delete(orderId);
    fills.push({orderId,date,time,side:o.side,price,shares:n,amount,fee,tax,remaining:o.remaining});
  }
  return {request,fill};
}

export function mockExecution(result, runId, ticker, commands = []) {
  const {events,metrics,execution} = result;
  check(execution?.mode === 'mock' && execution.brokerOrdersSent === 0 && execution.initialCapital === 10_000_000
    && Array.isArray(events) && metrics?.dailyEquity?.length);
  const broker = mockBroker(ticker,execution.initialCapital);
  const apiCalls = callMockTradingApi(events,runId,ticker);
  check(apiCalls.length === events.length);
  const rows = [];
  let i = 0, previous = '';
  function capture(mark, shares, time) {
    check(Number.isSafeInteger(shares) && shares >= 0 && Number.isFinite(mark.stockValue));
    const row = broker.request({op:'balance',price:shares ? mark.stockValue/shares : undefined});
    check((row.positions[0]?.shares ?? 0) === shares && Number.isFinite(mark.cash) && Number.isFinite(mark.equity)
      && Math.abs(row.cash-mark.cash) <= 0.021 && Math.abs(row.equity-mark.equity) <= 0.031);
    rows.push({...row,date:mark.date,time});
  }
  for (const close of metrics.dailyEquity) {
    check(/^\d{4}-\d\d-\d\d$/.test(close.date) && close.date > previous);
    previous = close.date;
    let lastTime = '';
    while (events[i]?.date === close.date) {
      const event = events[i], call = apiCalls[i++];
      check(/^\d{6}$/.test(event.time) && event.time >= lastTime);
      lastTime = event.time;
      const receipt = broker.request({op:event.side,id:call.requestId,price:event.price,qty:event.shares});
      broker.fill(receipt.orderId,event);
      Object.assign(call,receipt,{filled:event.shares,remaining:0});
      capture(event,event.sharesHeld,event.time);
    }
    capture(close,close.shares,null);
  }
  check(i === events.length);
  const replies = commands.map(command => broker.request(command));
  return {apiCalls,account:{mode:'mock',brokerOrdersSent:0,rows:rows.reverse(),replies,
    available:broker.request({op:'buyingPower'}),sellable:broker.request({op:'sellable'}),
    executions:broker.request({op:'executions'}),openOrders:broker.request({op:'openOrders'})}};
}
