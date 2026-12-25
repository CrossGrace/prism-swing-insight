import {test} from 'node:test';
import assert from 'node:assert/strict';
import {sma, rsi, macd, cloud, dailyRange, linesBelow, nearest, stacked, turns, trend, volumeByPrice, zones} from '../dashboard/swing/gui/indicators.mjs';

let seed = 7;
const random = () => (seed = seed*16807%2147483647)/2147483647;
const bars = [];
for (let i=0,close=1000;i<260;i++) {
  const open = close*(1+(random()-0.5)*0.02);
  close = open*(1+(random()-0.5)*0.05);
  bars.push({open,close,high:Math.max(open,close)*(1+random()*0.01),low:Math.min(open,close)*(1-random()*0.01),volume:1000});
}
const closes = bars.map(b=>b.close);
const near = (a,b) => assert.ok(Math.abs(a-b)<1e-6,a+' is not '+b);

test('averages, RSI and MACD match the plain definitions and stay unknown without history',()=>{
  const line = sma(closes,20);
  assert.equal(line[18],null);
  near(line[200],closes.slice(181,201).reduce((a,b)=>a+b)/20);
  const strength = rsi(closes);
  assert.equal(strength[13],null);
  let up=0,down=0;
  for(let i=1;i<=14;i++){ const d=closes[i]-closes[i-1]; if(d>0) up+=d; else down-=d; }
  near(strength[14],100-100/(1+up/down));
  assert.equal(rsi(Array(20).fill(5)).at(-1),50);
  assert.equal(rsi(Array.from({length:20},(_,i)=>i+1)).at(-1),100);
  const ema = n => closes.reduce((e,v)=>e+2/(n+1)*(v-e));
  const m = macd(closes);
  assert.equal(m[59],null);
  near(m.at(-1).line,ema(12)-ema(26));
  near(m.at(-1).gap,m.at(-1).line-m.at(-1).signal);
});

test('the cloud on screen was calculated 26 sessions earlier',()=>{
  const c = cloud(bars), middle = (to,n) => { const w=bars.slice(to-n+1,to+1);
    return (Math.max(...w.map(b=>b.high))+Math.min(...w.map(b=>b.low)))/2; };
  assert.equal(c[76],null);
  near(c[77].b,middle(51,52));
  near(c[200].a,(middle(174,9)+middle(174,26))/2);
  // With a lead the rows go on after the last session, and nothing before that changes.
  const ahead = cloud(bars,26,26);
  assert.equal(ahead.length,bars.length+26);
  assert.deepEqual(ahead.slice(0,bars.length),c);
  near(ahead.at(-1).b,middle(259,52));
});

test('volume by price keeps the whole volume and stays unknown without any',()=>{
  const bins = volumeByPrice(bars), sum = list => list.reduce((s,b)=>s+b.volume,0);
  assert.equal(bins.length,24);
  assert.ok(Math.abs(sum(bins)-sum(bars))<1e-3);
  near(bins[0].low,Math.min(...bars.map(b=>b.low)));
  near(bins.at(-1).high,Math.max(...bars.map(b=>b.high)));
  assert.deepEqual(volumeByPrice(bars.map(b=>({...b,volume:0}))),[]);
});

test('no value changes when later bars arrive',()=>{
  const cut = bars.slice(0,200), short = cut.map(b=>b.close);
  assert.deepEqual(sma(closes,60).slice(0,200),sma(short,60));
  assert.deepEqual(rsi(closes).slice(0,200),rsi(short));
  assert.deepEqual(macd(closes).slice(0,200),macd(short));
  assert.deepEqual(cloud(bars).slice(0,200),cloud(cut));
  assert.deepEqual(turns(bars).filter(p=>p.i<197),turns(cut));
});

test('turning points need three later bars, zones need two touches',()=>{
  const flat = [10,11,12,15,12,11,10,11,12,15.2,12,11,10].map(v=>({high:v+0.5,low:v-0.5}));
  const points = turns(flat);
  assert.deepEqual(points.map(p=>[p.i,p.kind]),[[3,'high'],[6,'low'],[9,'high']]);
  assert.equal(turns(flat.slice(0,12)).length,2);
  assert.deepEqual(zones(points),[{low:15.5,high:15.7,touches:2}]);
  const t = trend(points,'high');
  near(t.at(3),15.5); near(t.at(9),15.7);
  assert.equal(trend(points,'low'),null);
});

test('labels at nearly the same height are moved apart and stay above the floor',()=>{
  assert.deepEqual(stacked([50,20,22,24],14,200),[[1,20],[2,34],[3,48],[0,62]]);
  assert.deepEqual(stacked([90,95],14,100),[[0,86],[1,100]]);
  assert.deepEqual(stacked([10,60],14,100),[[0,10],[1,60]]);
  assert.deepEqual(stacked([],14,100),[]);
});

test('only the closest zones are drawn, named by their side of the price',()=>{
  const list=[10,20,30,40,50,60].map(v=>({low:v,high:v+1,touches:2}));
  assert.deepEqual(nearest(list,40.5).map(z=>[z.low,z.name]),[[20,'지지'],[30,'지지'],[40,'현재가'],[50,'저항'],[60,'저항']]);
  assert.deepEqual(nearest([],40),[]);
});

test('the daily range is the mean of 14 full days and unknown with fewer',()=>{
  const wide = Array.from({length:20},(_,i) => ({close:100,high:i < 6 ? 150 : 103,low:99}));
  near(dailyRange(wide),4);
  assert.equal(dailyRange(wide.slice(0,13)),null);
  assert.equal(dailyRange([...wide.slice(0,19),{close:0,high:1,low:0}]),null);
});

test('the lines below a price come nearest first, at most five, and a missing one is named and never 0',()=>{
  // Rises by 1 a day, with a dip every ten days that makes the lows and a peak that makes the highs.
  const up = Array.from({length:240},(_,i) => { const close = 1000+i-(i%10 === 5 ? 12 : 0); return {close,high:close+2,low:close-2}; });
  const price = up.at(-1).close, {rows,none} = linesBelow(up,up.slice(-120),price);
  assert.equal(rows.length,5);
  assert.ok(rows.every((l,i) => l.price > 0 && l.price < price && (!i || l.price <= rows[i-1].price)));
  near(rows.find(l => l.name === '5일 평균').price,sma(up.map(b => b.close),5).at(-1));
  const trendLine = linesBelow(up,up.slice(-120),price,99).rows.find(l => l.name === '상승 추세선');
  near(trendLine.price,trend(turns(up.slice(-120)),'low').at(119));
  assert.deepEqual(none.filter(n => n.name.endsWith('평균')),[]);
  // Falling prices: every line is above, and a falling line through the lows is no rising trend line.
  const down = up.map(b => b).toReversed(), below = linesBelow(down,down.slice(-120),900);
  assert.deepEqual(below.rows,[]);
  assert.deepEqual(below.none.map(n => [n.name,n.why]),[['상승 추세선','없음'],['구름대','가격보다 위에 있음'],['5일 평균','가격보다 위에 있음'],
    ['20일 평균','가격보다 위에 있음'],['60일 평균','가격보다 위에 있음'],['120일 평균','가격보다 위에 있음'],['지지 가격대','없음']]);
  const short = linesBelow(up.slice(0,30),up.slice(0,30),5000);
  assert.deepEqual(short.none.filter(n => n.why.includes('자료 부족')).map(n => n.name),['구름대','60일 평균','120일 평균']);
  assert.deepEqual(linesBelow([],[],1000),{rows:[],none:[]});
  assert.deepEqual(linesBelow(up,up,NaN),{rows:[],none:[]});
});
