import {test} from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {calculate,dailyMarks} from '../tools/selected_paper.mjs';
import {replayR4,replayS1} from '../tools/oci_r4.mjs';

const before='2026-12-18', first='2026-12-21', next='2026-12-22';
const bar=(minute,price,low=price,high=price,volume=50)=>({minute,open:price,high,low,close:price,volume});
const session=(date,priorCompleteClose,bars)=>({date,sessionStartMinute:540,continuousLast:919,
  priorCompleteClose,bars,signals:[]});
const answer={action:'ALLOW',risk:'LOW',entryFactor:1,spacingFactor:1,weights:[35,25,10,10,10,10,0],
  targetFactors:[1,1,1],rationale:'fixture',warning:'risk',evidence_ids:['PRICE'],links:[]};
const entry=(date,price)=>({...session(date,200000,[bar(540,price,price-1000),bar(919,price)]),
  ids:['PRICE'],answer});
const missing=(date,prior,bars)=>({...session(date,prior,bars),missingDecision:true});
const strong={at:600,status:'OK',close:170000,methods:{pattern:[7],rebound:[7]}};
const cases=[['r4','010060',180000,192600],['r4','005850',180000,192600],['s1','005930',186000,191600]];

for (const [policy,ticker,price,target] of cases) {
  const replay=rows=>calculate(policy,rows,ticker);

  test(ticker+' missing forward turn carries shares, blocks opening and intraday adds, then resumes',()=>{
    const history=entry(before,price);
    const gap={...missing(first,price,[bar(540,160000),bar(599,170000),bar(601,140000),bar(919,169000)]),
      signals:[strong]};
    const book=replay([history,gap]);
    const opening=replay([history]);
    assert.equal(opening.shares,5);
    assert.deepEqual(book.fills,opening.fills);
    assert.deepEqual(book.days[0],opening.days[0]);
    assert.deepEqual(book.missingDecisions,[first]);
    const day=book.days[1];
    assert.equal(day.decisionStatus,'MISSING');
    assert.equal(day.status,'MARKED');
    assert.equal(day.cash,opening.cash);
    assert.equal(day.count,opening.fills.length);
    assert.equal(day.shares,5);
    assert.equal(day.mark,169000);
    assert.equal(day.equity,opening.cash+5*169000);
    assert.equal(day.net,book.net);
    assert.deepEqual(replay([gap]).fills,[]);
    assert.throws(()=>dailyMarks([day],[{date:first,minute:540,side:'buy',qty:1,cash:0}]));
    const preopen=replay([history,missing(first,price,[])]);
    assert.equal(preopen.days[1].status,'PREOPEN');
    assert.equal(preopen.days[1].mark,price);
    assert.equal(preopen.equity,opening.equity);
    assert.equal(preopen.days[1].close,null);
    const exited=replay([history,missing(first,price,[bar(540,price,price,194000),bar(919,200000,200000,220000)])]);
    assert.equal(exited.fills[1].price,target);
    assert.ok(exited.fills.slice(1).every(e=>e.date===first && e.side==='sell' && e.reason==='TARGET'));
    assert.equal(exited.shares,0);
    const rows=[history,missing(first,price,[bar(540,price,price,194000),bar(919,200000,200000,220000)]),
      entry(next,price)];
    const resumed=replay(rows);
    assert.deepEqual(resumed.days.slice(0,2),exited.days);
    assert.deepEqual(resumed.fills.slice(0,-1),exited.fills);
    assert.equal(resumed.fills.at(-1).date,next);
    assert.equal(resumed.fills.at(-1).side,'buy');
    assert.equal(resumed.days[2].decisionStatus,undefined);
    assert.equal(resumed.days[2].shares,resumed.shares);
    assert.equal(resumed.days[2].cash,resumed.cash);
    assert.equal(resumed.days[2].count,resumed.fills.length);
    assert.equal(resumed.days[1].count,exited.fills.length);
    assert.equal(resumed.days[2].equity,resumed.equity);
    assert.equal(resumed.days[2].net,resumed.net);
    assert.ok(!Object.hasOwn(rows[1],'answer') && !Object.hasOwn(rows[1],'ids'));
  });

  test(ticker+' missing turns preserve three-day exit and confirmed stop liquidity',()=>{
    const history=entry(before,price);
    const timed=replay([history,missing(first,price,[bar(919,price)]),missing(next,price,[bar(919,price)])]);
    assert.deepEqual(timed.missingDecisions,[first,next]);
    assert.equal(timed.fills.at(-1).reason,'TIME');
    assert.equal(timed.closed,1);
    const full={...history,bars:[...Array.from({length:6},(_,i)=>bar(540+i,price,price-8000)),bar(919,price)]};
    const stop=replay([full,missing(first,price,[bar(540,120000,120000,120000,0),bar(541,130000),bar(919,130000)])]);
    assert.equal(stop.fills.filter(x=>x.side==='buy').length,6);
    assert.equal(stop.fills.at(-1).reason,'STOP');
    assert.equal(stop.fills.at(-1).minute,541);
    assert.equal(stop.shares,0);
  });
}

test('explicit missing decisions only apply to the linked forward segment and designated books',()=>{
  const gap=missing(first,200000,[bar(919,190000)]);
  const run=row=>calculate('r4',[row],'010060');
  for(const override of [{date:before},{date:'2026-12-99'},{date:'2026-12-26'},{answer},{ids:[]},{answer:null},{missingDecision:'true'},
      {missingDecision:false},{missingDecision:undefined}]) assert.throws(()=>run({...gap,...override}));
  for(const [policy,ticker] of [['base','010060'],['r4','005930'],['r4','000000'],['s1','010060']])
    assert.throws(()=>calculate(policy,[gap],ticker));
  assert.throws(()=>replayR4([gap],true));
  assert.throws(()=>replayS1('005930',[gap],true));
  const malformed={...entry(first,186000),answer:{...answer,weights:[]}};
  const rejected=calculate('s1',[malformed],'005930');
  assert.deepEqual(rejected.invalidDates,[first]);
  assert.deepEqual(rejected.missingDecisions,[]);
  assert.deepEqual(rejected.fills,[]);
});


test('the Python worker command keeps the actual post-gap opinion and a stable historical prefix',()=>{
  const script=fileURLToPath(new URL('../tools/selected_paper.mjs',import.meta.url));
  const firstDay=entry(before,180000);
  const rows=[firstDay,missing(first,180000,[bar(919,200000,200000,210000)]),{
    ...entry(next,180000), ids:['PRICE','FRED','INDEX_CLOSE'],
    answer:{...answer,evidence_ids:['INDEX_CLOSE'],entryFactor:1.2},
  }];
  const input=JSON.stringify({policy:'r4',ticker:'010060',rows});
  const book=JSON.parse(execFileSync(process.execPath,['--no-warnings',script],{input,env:{}}));
  const historical=calculate('r4',[firstDay],'010060');
  assert.deepEqual(book.days[0],historical.days[0]);
  assert.deepEqual(book.fills.slice(0,historical.fills.length),historical.fills);
  assert.equal(book.days[1].shares,0);
  assert.equal(book.days[2].count,book.days[1].count);
  assert.equal(book.days[2].mark,180000);
  assert.equal(book.days[2].cash,book.days[1].cash);
  assert.deepEqual(book.missingDecisions,[first]);
});
