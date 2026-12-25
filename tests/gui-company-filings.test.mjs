import assert from 'node:assert/strict';
import {mkdtemp,mkdir,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {companyFilings,filingKind,quarters,recentFilings} from '../server/handlers/company-filings.mjs';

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

// Labels computed once with kinds() of study N1225-18.
test('a title is company news, bad company news or routine as in the study', () => {
  for(const [title,kind] of [
    ['단일판매ㆍ공급계약체결','news'],
    ['단일판매ㆍ공급계약체결(자회사의 주요경영사항)','news'],
    ['단일판매ㆍ공급계약해지','bad'],
    ['연결재무제표기준영업(잠정)실적(공정공시)','news'],
    ['매출액또는손익구조30%(대규모법인은15%)이상변경','news'],
    ['유상증자결정','bad'],
    ['유상증자결정(종속회사의주요경영사항)','news'],
    ['주요사항보고서(유상증자결정)','bad'],
    ['주요사항보고서(전환사채권발행결정)','bad'],
    ['주요사항보고서(자기주식취득결정)','news'],
    ['주식소각결정(자회사의 주요경영사항)','news'],
    ['현금ㆍ현물배당결정','routine'],
    ['현금ㆍ현물배당을위한주주명부폐쇄(기준일)결정','routine'],
    ['[기재정정]단일판매ㆍ공급계약체결','routine'],
    ['[기재정정]투자판단관련주요경영사항(자회사의 주요경영사항)','routine'],
    ['투자판단관련주요경영사항(자회사의 주요경영사항)','news'],
    ['금전대여결정','routine'],
    ['타법인주식및출자증권취득결정','news'],
    ['신규시설투자등','news'],
    ['주주총회소집결의','routine'],
    ['정기주주총회결과','routine'],
    ['소송등의제기ㆍ신청(경영권분쟁소송)','bad'],
    ['횡령ㆍ배임혐의발생','bad'],
    ['조회공시요구(풍문또는보도)','news'],
    ['조회공시요구(풍문또는보도)에대한답변(미확정)','news'],
    ['조회공시요구(현저한시황변동)에대한답변(중요공시대상없음)','routine'],
    ['기업가치제고계획(자율공시)','news'],
    ['기타경영사항(자율공시)','news'],
    ['기타경영사항(자율공시) (배당기준일 안내)','routine'],
    ['분기보고서 (2026.09)','routine'],
    ['생산중단','bad'],
    ['최대주주변경을수반하는주식담보제공계약체결','news']]) assert.equal(filingKind(title),kind,title);
});

test('the decision page gets the filings since the last trading day, over a holiday too', async t => {
  const state=await mkdtemp(join(tmpdir(),'filings-'));
  t.after(()=>rm(state,{recursive:true}));
  const root=join(state,'prism-watchlist'), now=Date.parse('2026-12-28T08:10:00+09:00'), since='2026-12-24';
  assert.equal(await recentFilings(root,'005930',since,now),null);
  const folder=join(state,'prism-agent-db1/stores/company'), checked='2026-12-27T22:48:00+00:00';
  await mkdir(folder,{recursive:true});
  const db=new DatabaseSync(join(folder,'company.sqlite3'));
  db.exec(`PRAGMA application_id=${0x50434f4d};
    CREATE TABLE filings(receipt,symbol,title,filer,filed,note,seen);
    CREATE TABLE accounts(receipt,symbol,year,report,scope,statement,place,account,currency,amount,total,before,before_total,seen);
    CREATE TABLE runs(symbol,at,result,calls,filings,accounts);
    INSERT INTO runs VALUES('005930','${checked}','OK',1,1,0),('005850','${checked}','OK',1,0,0)`);
  const add=db.prepare("INSERT INTO filings VALUES(?,'005930',?,'시험 회사',?,'','x')");
  const file=(receipt,title)=>add.run(receipt,title,receipt.slice(0,4)+'-'+receipt.slice(4,6)+'-'+receipt.slice(6,8));
  file('20261223000001','유상증자결정');
  file('20261224000001','분기보고서 (2026.09)');
  file('20261225000001','단일판매ㆍ공급계약체결');
  file('20261228000001','횡령ㆍ배임혐의발생');
  for(const title of ['임원ㆍ주요주주특정증권등소유상황보고서','주식등의대량보유상황보고서(일반)','최대주주등소유주식변동신고서']) file('2026122800001'+title.length,title);
  const result=await recentFilings(root,'005930',since,now);
  assert.deepEqual([result.since,result.checked],[since,checked]);
  assert.deepEqual(result.rows.map(r=>[r.date,r.kind]),[['2026-12-28','bad'],['2026-12-25','news'],['2026-12-24','routine']]);
  assert.deepEqual(Object.keys(result.rows[0]),['date','title','filer','link','kind']);
  assert.deepEqual((await recentFilings(root,'005850',since,now)).rows,[]);
  assert.equal(await recentFilings(root,'010060',since,now),null);     // Never collected.
  for(const unknown of [null,undefined]) assert.equal(await recentFilings(root,'005930',unknown,now),null);
  for(let i=10;i<22;i++) file('202612280001'+i,'분기보고서');
  db.close();
  const many=(await recentFilings(root,'005930',since,now)).rows;
  assert.deepEqual([many.length,many[0].link.slice(-14)],[10,'20261228000121']);
});
