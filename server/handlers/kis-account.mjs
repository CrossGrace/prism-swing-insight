import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {mkdirSync} from 'node:fs';
import {homedir} from 'node:os';
import {join} from 'node:path';
import {readDashboardSnapshot} from '../../tools/prism_local_store.mjs';
import {mockExecution} from '../../dashboard/swing/policy-lab/runtime/kis-mock.mjs';

function number(value) {
  if (!['string','number'].includes(typeof value) || !/^-?\d+(\.\d+)?$/.test(String(value).trim())) return null;
  const n = Number(value);
  return Math.abs(n) <= Number.MAX_SAFE_INTEGER ? n : null;
}

function count(value) {
  const n = number(value);
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

export async function readBalance(env, ticker, request) {
  const {KIS_APP_KEY: appkey, KIS_APP_SECRET: appsecret, KIS_ACCESS_TOKEN: token,
    KIS_CANO: CANO, KIS_ACNT_PRDT_CD: ACNT_PRDT_CD} = env;
  if (!appkey || !appsecret || !token || !/^\d{8}$/.test(CANO) || !/^\d{2}$/.test(ACNT_PRDT_CD)
      || !/^\d{6}$/.test(ticker)) throw Error('configuration');
  const signal = AbortSignal.timeout(15000);
  async function query(path, tr_id, params, continuation = '') {
    const url = new URL('https://openapi.koreainvestment.com:9443/uapi/domestic-stock/v1/trading/' + path);
    url.search = new URLSearchParams({CANO, ACNT_PRDT_CD, ...params});
    const res = await request(url, {redirect:'error', signal, headers:{
      appkey, appsecret, authorization:'Bearer ' + token, custtype:'P', tr_id, tr_cont:continuation,
    }});
    if (!res.ok) throw Error('http');
    const body = await res.json();
    if (body.rt_cd !== '0') throw Error('broker');
    return [body, res.headers.get('tr_cont')?.trim()];
  }
  const positions = [], seen = new Set(), cursors = new Set();
  let fk = '', nk = '', summary;
  for (;;) {
    const [body, more] = await query('inquire-balance','TTTC8434R',{
      AFHR_FLPR_YN:'N', OFL_YN:'', INQR_DVSN:'02', UNPR_DVSN:'01', FUND_STTL_ICLD_YN:'N',
      FNCG_AMT_AUTO_RDPT_YN:'N', PRCS_DVSN:'00', CTX_AREA_FK100:fk, CTX_AREA_NK100:nk,
    }, cursors.size ? 'N' : '');
    if (!Array.isArray(body.output1) || !['','D','E','F','M'].includes(more)) throw Error('partial');
    const s = body.output2?.[0];
    if (!s || number(s.tot_evlu_amt) === null || number(s.dnca_tot_amt) === null) throw Error('summary');
    const totals = {cash:number(s.dnca_tot_amt), equity:number(s.tot_evlu_amt),
      nextSettlement:number(s.nxdy_excc_amt), provisional:number(s.prvs_rcdl_excc_amt)};
    if (summary && JSON.stringify(summary) !== JSON.stringify(totals)) throw Error('changed');
    summary = totals;
    for (const row of body.output1) {
      const shares = count(row.hldg_qty), code = row.pdno?.trim();
      if (shares === null || !code || seen.has(code)) throw Error('holdings');
      seen.add(code);
      if (!shares) continue;
      const value = number(row.evlu_amt);
      positions.push({code, name:String(row.prdt_name ?? ''), shares, sellable:count(row.ord_psbl_qty),
        avg:number(row.pchs_avg_pric), price:number(row.prpr), value, pnl:number(row.evlu_pfls_amt),
        rate:number(row.evlu_pfls_rt), weight:value !== null && summary.equity > 0 ? value / summary.equity * 100 : null});
    }
    if (!['F','M'].includes(more)) break;
    fk = body.ctx_area_fk100;
    nk = body.ctx_area_nk100;
    const key = JSON.stringify([fk,nk]);
    if (typeof fk !== 'string' || typeof nk !== 'string' || !(fk+nk).trim()
        || cursors.has(key) || cursors.size >= 49) throw Error('pagination');
    cursors.add(key);
  }
  const captured = new Date().toISOString();
  let available = null;
  try {
    const [body] = await query('inquire-psbl-order','TTTC8908R',{PDNO:ticker, ORD_UNPR:'0',
      ORD_DVSN:'01', CMA_EVLU_AMT_ICLD_YN:'N', OVRS_ICLD_YN:'N'});
    available = number(body.output?.ord_psbl_cash);
  } catch { /* Balance remains valid without a buying power quote. */ }
  return {...summary, captured, positions, ticker, available};
}

export function history(env, snapshot, dir = join(homedir(), '.prism-kis')) {
  const account = createHash('sha256').update(env.KIS_CANO + ':' + env.KIS_ACNT_PRDT_CD).digest('hex');
  mkdirSync(dir, {recursive:true, mode:0o700});
  const db = new DatabaseSync(join(dir,'balance.sqlite'));
  try {
    db.exec('CREATE TABLE IF NOT EXISTS balances(account TEXT, captured TEXT, data TEXT, PRIMARY KEY(account,captured))');
    if (snapshot) db.prepare('INSERT INTO balances VALUES(?,?,?)').run(account,snapshot.captured,JSON.stringify(snapshot));
    return db.prepare('SELECT data FROM balances WHERE account=? ORDER BY captured DESC LIMIT 100')
      .all(account).map(row => JSON.parse(row.data));
  } finally { db.close(); }
}

export async function accountResponse(req, url, input) {
  const h = req.headers;
  if (req.method !== 'POST' || h.origin !== 'http://' + h.host || h['sec-fetch-site'] !== 'same-origin'
      || h['x-prism-account'] !== 'read' || Object.keys(h).some(k => /^(forwarded|x-forwarded-|cf-)/.test(k))
      || !['127.0.0.1','::1','::ffff:127.0.0.1'].includes(req.socket.remoteAddress)) return [403,{}];
  const ticker = url.searchParams.get('ticker');
  if (!/^\d{6}$/.test(ticker)) return [400,{}];
  const id = url.searchParams.get('run');
  if (input !== undefined && (!id || input?.mode !== 'mock' || !Array.isArray(input.commands)
      || input.commands.length > 32 || input.commands.some(c => !c || !['balance','buyingPower','sellable',
        'buy','sell','amend','cancel','openOrders','executions'].includes(c.op)))) return [400,{}];
  if (url.searchParams.size !== (id === null ? 1 : 2)
      || id !== null && !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id)) return [400,{}];
  try {
    return await readDashboardSnapshot(db => {
      const run = savedAccount(db,ticker,id);
      if (!run) return [404,{state:'missing'}];
      if (id && run.id !== id || run.result.historySource || run.result.provider) return [409,{state:'invalid'}];
      try {
        const {account} = mockExecution(run.result,run.id,ticker,input?.commands);
        return [200,{...account,run:run.id,rows:account.rows.slice(0,100)}];
      } catch { return [409,{state:'invalid'}]; }
    });
  } catch { return [503,{state:'storage'}]; }
}

function savedAccount(db,ticker,id) {
  const row = db.prepare(`SELECT value_json FROM prism_records WHERE table_name='prism_simulation_runs'
    AND json_extract(value_json,'$.owner_id')='local' AND json_extract(value_json,'$.summary.ticker')=?
    AND (? IS NULL OR record_key=?) AND json_extract(value_json,'$.result.execution.mode')='mock'
    AND coalesce(json_extract(value_json,'$.synthetic'),0)=0 AND coalesce(json_extract(value_json,'$.result.synthetic'),0)=0
    AND length(CAST(value_json AS BLOB)) <= 16000000
    ORDER BY json_extract(value_json,'$.created_at') DESC, record_key DESC LIMIT 1`)
    .get(ticker,id,JSON.stringify([id]));
  return row && JSON.parse(row.value_json);
}

// Only project reconciled mock values onto the read-only dashboard.
export function accountSnapshot(db,ticker,id = null) {
  try {
    const run = savedAccount(db,ticker,id);
    if (!run) return {state:'missing'};
    const {result} = run;
    if (id && run.id !== id || result.historySource || result.provider) return {state:'invalid'};
    const {account} = mockExecution(result,run.id,ticker);
    const marks = account.rows.filter(row=>row.time).reverse();
    const fills = account.executions.fills.map((f,i)=>{
      const e = result.events[i], row = marks[i];
      return {date:f.date,time:f.time,side:f.side,shares:f.shares,price:f.price,amount:f.amount,
        fee:f.fee,tax:f.tax,cash:row.cash,held:e.sharesHeld,weight:row.positions[0]?.weight ?? (row.equity>0 ? 0 : null),
        realized:f.side==='sell' && Number.isFinite(e.realizedPnl) ? e.realizedPnl : null,
        reason:typeof e.reason==='string' ? e.reason.slice(0,120) : null};
    });
    return {state:'mock',initial:result.execution.initialCapital,now:account.rows[0],fills,
      daily:account.rows.filter(row=>!row.time).map(row=>({
        date:row.date,cash:row.cash,equity:row.equity,shares:row.positions[0]?.shares ?? 0,
        value:row.positions[0]?.value ?? 0,weight:row.positions[0]?.weight ?? (row.equity>0 ? 0 : null),
      }))};
  } catch { return {state:'invalid'}; }
}
