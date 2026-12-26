// Made-up live folders of several stocks with round numbers, as the executor, the preflight and the feed write them.
import {chmodSync,mkdirSync,rmSync,writeFileSync} from 'node:fs';
import {dirname,join} from 'node:path';

export const day='2027-01-12', before='2027-01-11', at=time=>day+'T'+time+':00+09:00';
export const names={'010060':'OCI홀딩스','005850':'에스엘','005930':'삼성전자'};
const prices={'010060':100000,'005850':50000,'005930':80000};
const checks='session events stock daily_bar preopen_data broker_login broker_balance broker_cash broker_debt broker_orders reconcile ai_decision loss_limit kill_switch alert sleep disk clock approval system_ready'
  .split(' ').map(id=>({id,ok:true,reason:'확인'}));
export const folder=ticker=>ticker==='010060'?'prism-live-oci':'prism-live-'+ticker;

export function liveStocks(root) {
  const put=(file,value)=>{
    const path=join(root,file);
    mkdirSync(dirname(path),{recursive:true,mode:0o700});
    writeFileSync(path,typeof value==='string'?value:Array.isArray(value)?value.map(e=>JSON.stringify(e)).join('\n')+'\n':JSON.stringify(value),{mode:0o600});
    chmodSync(path,0o600);
  };
  const env={PRISM_LIVE_OCI_ROOT:join(root,folder('010060')),PRISM_FEED_ROOT:join(root,'feed'),PRISM_SWING_HEALTH:join(root,'health'),
    PRISM_WATCH_ROOT:join(root,'prism-watchlist'),PRISM_OCI_BOARD_ROOT:join(root,'board')};
  const status=(ticker,change={})=>({version:1,date:day,at:at('10:30'),mode:'LIVE',armed:true,policy:'r6',ticker,buyBlocks:[],capitalCap:5000000,
    position:null,openOrders:[],pnl:{realized:0,unrealized:0,day:0,total:0},limits:{dayLoss:250000,totalLoss:1000000,hit:null},unsold:false,
    halt:null,lastReconcile:{at:at('10:29'),ok:true},...change});
  const approval=(ticker,change={})=>put(folder(ticker)+'/approval-status.json',{version:1,ticker,event:'PREPARED',at:at('08:46'),
    standingAt:before+'T17:00:00+09:00',dailyAt:at('08:46'),revokedAt:null,verifiedAt:at('08:46'),policy:'r6',share:50,...change});
  const session=(ticker,more=[])=>put(folder(ticker)+'/'+day+'/events.jsonl',[{type:'session',at:at('08:52'),date:day,policy:'r6',capitalCap:5000000,
    capitalSource:'USER_CONFIRMED',fee:.0002,tax:.002,position:null},...more].map((e,i)=>({seq:i+1,book:'LIVE/r5',...e})));
  const plan=ticker=>{
    const dir='prism-r5/'+ticker+'/'+day+'/';
    put(dir+'plan.json',{version:1,policy:'r5',ticker,date:day,completed:at('08:23'),priorClose:prices[ticker],status:'ALLOW',veto:true,
      recipe:'mhl/2/2/own/none/c10/six/both',levels:[2,4,6,8,10,12],weights:[10,10,10,15,20,20],targets:[],stop:6,stopFrom:6,hold:10,exitAt:'close'});
    for(const id of ['m','h','l']) put(dir+id+'/answer.json',{model:'gpt-6.3-astra',effort:'high',invalid:null,
      answer:{action:'ALLOW',risk:'MEDIUM',firstDip:2,rationale:names[ticker]+' 시험용 이유입니다.',warning:'시험용 주의입니다.'}});
  };
  const feed=(change={})=>put('feed/latest.json',{version:1,at:at('10:30'),connected:true,gaps:[],session:{date:day,open:'09:00',continuousEnd:'15:20',close:'15:30'},
    symbols:Object.fromEntries(Object.entries(prices).map(([ticker,price])=>[ticker,{price:price*.99,changePct:-1,receivedAt:at('10:30'),tradeAt:at('10:30'),
      vi:false,halted:false}])),...change});
  // One approved stock on an ordinary day. `change` goes into the status, null leaves the status away.
  const stock=(ticker,change={},more)=>{
    approval(ticker);
    plan(ticker);
    session(ticker,more);
    put(folder(ticker)+'/'+day+'/preflight.json',{version:1,date:day,at:at('08:50'),decision:'GO',checks});
    if(change) put(folder(ticker)+'/'+day+'/status.json',status(ticker,change));
  };
  // Two steps bought: 10 shares at the first price and 10 at the second.
  const holding=(ticker,change={})=>{
    const [one,two]=[.98,.96].map(x=>prices[ticker]*x), order=(id,stage,limit)=>[
      {type:'intent',at:at('09:0'+stage),id,side:'buy',stage,limit,qty:10,reason:null},{type:'accepted',at:at('09:0'+stage),id},
      {type:'fill',at:at('09:1'+stage),id,filled:10,amount:limit*10}];
    const gain=Math.round(prices[ticker]*.99*20-(one+two)*10)+(change.gain??0);
    stock(ticker,{position:{qty:20,avg:(one+two)/2,stage:2,stopPrice:prices[ticker]*.9,day:1},pnl:{realized:0,unrealized:gain,day:gain,total:gain},...change.status},
      [{type:'plan',at:at('09:00'),anchor:prices[ticker],r5:{policy:'r6',levels:[2,4,6,8,10,12],weights:[10,10,10,15,20,20],targets:[],stop:6,stopFrom:6,hold:10,exitAt:'close'}},
        ...order('a',1,one),...order('b',2,two)]);
  };
  const waiting=(ticker,change)=>stock(ticker,{buyBlocks:['MA200'],...change});
  const calendar=()=>put('health/latest.json',{date:day,session:true,calendarUnknown:false,
    observation:{calendar:{day,previous:before,next:'2027-01-13',open:'09:00',close:'15:30'}}});
  const remove=file=>rmSync(join(root,file),{recursive:true,force:true});
  feed();
  calendar();
  return {root,env,put,remove,status,approval,session,plan,feed,stock,holding,waiting};
}
