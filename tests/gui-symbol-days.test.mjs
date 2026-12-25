import assert from 'node:assert/strict';
import {once} from 'node:events';
import {mkdtemp,mkdir,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {createLocalDashboardServer} from '../server/local-dashboard.mjs';

const price={open:1,high:1,low:1,close:1,volume:1,change:null,volumeRatio:null};
const us={sp500:{day:'2026-12-23',value:7001.5,change:.5,basis:'KNOWN'},nasdaq:null,vix:null,usdkrw:null};
const body=extra=>JSON.stringify({price,flow:null,kospi:null,filings:null,news:null,plan:null,paper:null,
  missing:['flow','kospi','filings','news','plan','paper'],...extra});

test('serves the stored days newest last, read-only, without sealed days', async t => {
  const state=await mkdtemp(join(tmpdir(),'days-')), root=join(state,'prism-watchlist'), db1=join(state,'prism-agent-db1');
  const saved=process.env.PRISM_WATCH_ROOT, server=createLocalDashboardServer();
  process.env.PRISM_WATCH_ROOT=root;
  t.after(async()=>{
    server.close();
    if(saved===undefined) delete process.env.PRISM_WATCH_ROOT; else process.env.PRISM_WATCH_ROOT=saved;
    await rm(state,{recursive:true});
  });
  await mkdir(root);
  await mkdir(join(db1,'stores/summary'),{recursive:true});
  await writeFile(join(db1,'unified.json'),JSON.stringify({version:1,stores:{'prism-watchlist/market':'stores/watch'}}));
  await writeFile(join(db1,'registry.json'),JSON.stringify({version:1,symbols:{
    '005930':{name:'삼성전자',role:'watch',sealed:[]},'010060':{name:'OCI홀딩스',role:'watch',sealed:[['2026-07-13','2026-09-10']]},
    '000660':{name:'SK하이닉스',role:'research',sealed:[]}}}));
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const url='http://127.0.0.1:'+server.address().port+'/api/gui/v1/symbol-days';
  const get=async query=>{const r=await fetch(url+query);return [r.status,await r.json()];};

  assert.deepEqual(await get('?ticker=005930'),[200,{ticker:'005930',name:'삼성전자',days:[],missing:['days'],sealed:[],checked:null}]);
  const db=new DatabaseSync(join(db1,'stores/summary/summary.sqlite3'));
  db.exec(`PRAGMA application_id=${0x50534459};
    CREATE TABLE days(symbol,day,revision INTEGER,body,sources,changed,as_of);
    CREATE VIEW latest AS SELECT * FROM days d WHERE revision=(SELECT max(revision) FROM days WHERE symbol=d.symbol AND day=d.day);
    CREATE TABLE runs(at,result,added,revised);INSERT INTO runs VALUES('2026-12-24T11:47:00+00:00','OK',1,0)`);
  const add=(symbol,day,revision,extra)=>db.prepare('INSERT INTO days VALUES(?,?,?,?,?,?,?)')
    .run(symbol,day,revision,body(extra),'{"price":"watch"}','[]','2026-12-24T11:47:00+00:00');
  add('005930','2026-12-22',1);
  add('005930','2026-12-23',1);
  add('005930','2026-12-23',2,{news:{count:3}});
  add('005930','2026-12-24',1,{account:{cash:1},missing:['flow'],us,
    filings:{count:1,ownership:0,titles:[{receipt:'20261224000001',title:'분기보고서'}]}});
  add('005930','2999-01-04',1);
  add('010060','2026-09-10',1);
  add('010060','2026-09-11',1);
  db.close();

  const [status,data]=await get('?ticker=005930&limit=2');
  assert.equal(status,200);
  assert.deepEqual(data.days.map(d=>[d.date,d.revision,d.news?.count??null]),[['2026-12-23',2,3],['2026-12-24',1,null]]);
  assert.deepEqual(data.days[1].filings.titles,[{title:'분기보고서',link:'https://dart.fss.or.kr/dsaf001/main.do?rcpNo=20261224000001'}]);
  assert.deepEqual(data.missing,['flow','kospi','plan','paper']);
  assert.deepEqual(data.days.map(d=>d.us),[null,us]);
  assert.equal(data.days[1].account,undefined);
  assert.deepEqual(Object.keys(data),['ticker','name','days','missing','sealed','checked']);
  assert.deepEqual((await get('?ticker=010060'))[1].days.map(d=>d.date),['2026-09-11']);

  for(const query of ['','?ticker=5930','?ticker=005930&limit=0','?ticker=005930&limit=251','?ticker=005930&limit=1e1',
    '?ticker=005930&view=x','?ticker=005930&ticker=010060']) assert.equal((await get(query))[0],400,query);
  assert.equal((await get('?ticker=000660'))[0],404);
  assert.equal((await fetch(url+'?ticker=005930',{method:'POST'})).status,405);
  await writeFile(join(db1,'stores/summary/summary.sqlite3'),'broken');
  assert.equal((await get('?ticker=005930'))[0],503);
});
