// Read the private daily ledger without exposing broker references or account data.
import {lstat,readFile} from 'node:fs/promises';
import {join} from 'node:path';

const unknown=()=>({errors:null,lastErrorAt:null,unresolved:null,r4Ended:null,r4Session:null,sold:null});
function today(value,day,now){
  if(typeof value!=='string'||!/(Z|[+-]\d{2}:\d{2})$/.test(value))return null;
  const ms=Date.parse(value);
  return Number.isFinite(ms)&&ms<=now&&new Date(ms+32400000).toISOString().startsWith(day)
    ?new Date(ms).toISOString():null;
}

export async function ledger(root,day,now,policy='r4',named=policy){
  if(!root)return unknown();
  try{
    const path=join(root,day,'events.jsonl'),s=await lstat(path);
    if(!s.isFile()||s.size>16000000||(s.mode&0o077)||s.uid!==process.getuid())return unknown();
    const text=await readFile(path,'utf8');
    if(!text.endsWith('\n'))return unknown();
    const pending=new Set(),open=new Set(),sizes=new Map();
    let errors=0,lastErrorAt=null,seq=0,r4Ended=null,r4Session=null;
    let sawR4Session=false,r4SessionAt=null,endSeen=false,held=0,sold=null;
    const orders=new Map();
    for(const line of text.slice(0,-1).split('\n')){
      if(line.endsWith('\x18'))continue;
      const event=JSON.parse(line),at=today(event.at,day,now+2000);
      if(!at||event.seq!==++seq||!['DRY_RUN/r4','DRY_RUN/r5','LIVE/r4','LIVE/r5','LIVE/one-share-test'].includes(event.book))
        return unknown();
      if(event.type==='error'){errors++;lastErrorAt=at;}
      if(event.book==='LIVE/'+policy){
        // A later event from this book invalidates the earlier ending.
        if(endSeen)r4Ended=null;
        if(event.type==='session'){
          sawR4Session=event.date===day&&event.policy===named;
          r4SessionAt=sawR4Session?at:null;
          r4Session=sawR4Session&&event.capitalSource==='USER_CONFIRMED'
            &&Number.isSafeInteger(event.capitalCap)&&event.capitalCap>0
            ?{at,capitalCap:event.capitalCap}:null;
        }
        if(event.type==='session_end'){
          r4Ended=!endSeen&&sawR4Session&&Date.parse(at)>=Date.parse(r4SessionAt)?at:null;
          endSeen=true;
        }
        // When and why the last share went. Fills are cumulative per order, and a later buy means shares again.
        if(event.type==='session')held=event.position?.qty??0;
        if(event.type==='intent')orders.set(event.id,{side:event.side,reason:event.reason,filled:0});
        const order=event.type==='fill'?orders.get(event.id):null;
        if(order?.filled<event.filled||event.type==='manual'){
          held=order?held+(order.side==='sell'?-1:1)*(event.filled-order.filled):event.qty;
          if(order)order.filled=event.filled;
          sold=held===0?{at,reason:order?order.reason:'MANUAL'}:null;
        }
      }
      if(event.book.startsWith('LIVE/')){
        if(['intent','unknown','cancel_intent','cancel_unknown'].includes(event.type)&&!event.id)return unknown();
        const key=event.book+':'+event.id;
        if(['intent','unknown','cancel_intent','cancel_unknown'].includes(event.type))pending.add(key);
        if(event.type==='intent')sizes.set(key,event.qty);
        if(event.book==='LIVE/'+policy&&['intent','unknown','accepted','cancel_intent',
          'cancel_unknown','cancel_accepted','cancel_rejected','cancel_open'].includes(event.type))open.add(key);
        if(['accepted','closed','cancel_rejected','cancel_open'].includes(event.type)
          ||event.type==='fill'&&sizes.has(key)&&event.filled===sizes.get(key))pending.delete(key);
        if(event.book==='LIVE/'+policy&&(event.type==='closed'
          ||event.type==='fill'&&sizes.has(key)&&event.filled===sizes.get(key)))open.delete(key);
      }
    }
    if(!seq)return unknown();
    if(errors||pending.size||open.size)r4Ended=null;
    return {errors,lastErrorAt,unresolved:pending.size>0,r4Ended,r4Session,sold};
  }catch{return unknown();}
}
