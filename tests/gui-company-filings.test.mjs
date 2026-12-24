import assert from 'node:assert/strict';
import {mkdtemp,mkdir,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {companyFilings,quarters} from '../server/handlers/company-filings.mjs';

const row=(year,report,account,amount,total,extra={})=>({receipt:year+report,year,report,scope:'CFS',statement:'IS',account,
  currency:'KRW',amount,total,before:null,before_total:null,filed:'2026-01-01',...extra});

test('the fourth quarter is the year minus nine months and stays unknown without them', () => {
  const year=row(2025,'11011','영업이익',100,null,{before:80}), nine=row(2025,'11014','영업이익',20,70,{before:10,before_total:50});
  const [fourth,third]=quarters([year,nine]);
  assert.deepEqual([fourth.quarter,fourth.operating,fourth.operatingBefore],[4,30,30]);
  assert.deepEqual([third.quarter,third.operating,third.operatingBefore],[3,20,10]);
  assert.equal(quarters([year])[0].operating,null);
  assert.equal(fourth.revenue,null);
});

test('a corrected report replaces the older figures, other currencies are unknown', () => {
  const old=row(2026,'11012','매출액',5,9,{receipt:'20260814000001'}), fixed=row(2026,'11012','매출액',6,10,{receipt:'20260901000001',filed:'2026-09-01'});
  for(const rows of [[old,fixed],[fixed,old]]) {
    const [q]=quarters(rows);
    assert.deepEqual([q.revenue,q.filed],[6,'2026-09-01']);
  }
  assert.equal(quarters([row(2026,'11013','매출액',5,5,{currency:'USD'})])[0].revenue,null);
  assert.equal(quarters([row(2026,'11013','매출액',5,5,{scope:'OFS'})])[0].scope,'OFS');
});

test('reads the DB1 store without ownership reports and answers null when it is missing', async t => {
  const state=await mkdtemp(join(tmpdir(),'filings-'));
  t.after(()=>rm(state,{recursive:true}));
  const root=join(state,'prism-watchlist'), now=Date.parse('2026-12-24T12:00:00Z');
  assert.equal(await companyFilings(root,'010060',now),null);
  const folder=join(state,'prism-agent-db1/stores/company');
  await mkdir(folder,{recursive:true});
  const db=new DatabaseSync(join(folder,'company.sqlite3'));
  db.exec(`PRAGMA application_id=${0x50434f4d};
    CREATE TABLE filings(receipt,symbol,title,filer,filed,note,seen);
    CREATE TABLE accounts(receipt,symbol,year,report,scope,statement,place,account,currency,amount,total,before,before_total,seen);
    CREATE TABLE runs(symbol,at,result,calls,filings,accounts);
    INSERT INTO filings VALUES('20261113000001','010060','분기보고서 (2026.09)','OCI홀딩스','2026-11-13','','x'),
      ('20261201000001','010060','임원ㆍ주요주주특정증권등소유상황보고서','x','2026-12-01','','x'),
      ('20261230000001','010060','내일 공시','x','2026-12-30','','x'),('20261201000002','005930','다른 회사','x','2026-12-01','','x');
    INSERT INTO accounts VALUES('20261113000001','010060',2026,'11014','CFS','IS',23,'매출액','KRW',7,20,6,18,'x')`);
  assert.equal(await companyFilings(root,'010060',now),null);        // No complete run yet.
  db.exec("INSERT INTO runs VALUES('010060','2026-12-24T10:00:00+00:00','OK',1,1,1)");
  db.close();
  const result=await companyFilings(root,'010060',now);
  assert.deepEqual(result.filings,[{date:'2026-11-13',title:'분기보고서 (2026.09)',filer:'OCI홀딩스',
    link:'https://dart.fss.or.kr/dsaf001/main.do?rcpNo=20261113000001'}]);
  assert.deepEqual([result.quarters.length,result.quarters[0].revenue,result.quarters[0].operating],[1,7,null]);
});
