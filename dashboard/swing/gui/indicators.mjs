// Chart indicators from daily bars. Display only: no trading rule reads this file.
// Every value at index i uses bars up to i. A value that lacks history is null, never 0.
const mean = xs => xs.reduce((a,b) => a+b, 0) / xs.length;

export const averages = [5,20,60,120];
// Told apart from each other and from the red and blue candles, also with colour blindness.
export const averageColors = ['#c77700','#00947a','#7a3fc4','#c2347f'];

export function sma(values, n) {
  let sum = 0;
  return values.map((v,i) => {
    sum += v - (i >= n ? values[i-n] : 0);
    return i >= n-1 ? sum/n : null;
  });
}

// Wilder smoothing. The first value is a plain mean of the first n changes.
export function rsi(values, n = 14) {
  let up = 0, down = 0;
  return values.map((v,i) => {
    if (!i) return null;
    const gain = Math.max(0, v-values[i-1]), loss = Math.max(0, values[i-1]-v);
    if (i <= n) { up += gain/n; down += loss/n; }
    else { up = (up*(n-1)+gain)/n; down = (down*(n-1)+loss)/n; }
    return i < n ? null : up+down ? 100*up/(up+down) : 50;
  });
}

function ema(values, n) {
  let last;
  return values.map((v,i) => last = i ? last + 2/(n+1)*(v-last) : v);
}

// Exponential averages start from the first stored close, so the early values are hidden.
export function macd(values, warmup = 60) {
  const slow = ema(values,26), line = ema(values,12).map((v,i) => v-slow[i]), signal = ema(line,9);
  return values.map((_,i) => i < warmup ? null : {line:line[i], signal:signal[i], gap:line[i]-signal[i]});
}

// Ichimoku cloud at its display position: calculated 26 sessions earlier. `lead` adds the sessions after the last bar.
export function cloud(bars, shift = 26, lead = 0) {
  const middle = (i,n) => i < n-1 ? null :
    (Math.max(...bars.slice(i-n+1,i+1).map(b => b.high)) + Math.min(...bars.slice(i-n+1,i+1).map(b => b.low)))/2;
  return Array.from({length:bars.length+lead}, (_,i) => {
    const j = i-shift, b = middle(j,52);
    return b == null ? null : {a:(middle(j,9)+middle(j,26))/2, b};
  });
}

// A turning point is known only k sessions later, so the last k bars never hold one.
export function turns(bars, k = 3, from = 0) {
  const found = [];
  for (let i = Math.max(from,k); i < bars.length-k; i++)
    for (const [kind,key,sign] of [['high','high',1],['low','low',-1]]) {
      const price = bars[i][key], v = j => sign*bars[j][key];
      let ok = true;
      for (let j = 1; j <= k; j++) ok &&= v(i) > v(i-j) && v(i) >= v(i+j);
      if (ok) found.push({i,kind,price});
    }
  return found;
}

// Least-squares line through the last three confirmed highs (or lows).
export function trend(points, kind) {
  const used = points.filter(p => p.kind === kind).slice(-3);
  if (used.length < 2) return null;
  const x = mean(used.map(p => p.i)), y = mean(used.map(p => p.price));
  const slope = used.reduce((s,p) => s+(p.i-x)*(p.price-y), 0) / used.reduce((s,p) => s+(p.i-x)**2, 0);
  const at = i => y+slope*(i-x);
  return {kind, slope, at, from:used[0].i, points:used, miss:Math.max(...used.map(p => Math.abs(p.price/at(p.i)-1)))};
}

// Highs and lows within `width` of each other form one price zone. Two touches at least.
export function zones(points, width = 0.025) {
  const groups = points.toSorted((a,b) => a.price-b.price).map(p => [p]);
  while (groups.length > 1) {
    const gaps = groups.slice(1).map((g,i) => g.at(-1).price/groups[i][0].price-1);
    const best = gaps.indexOf(Math.min(...gaps));
    if (gaps[best] > width) break;
    groups.splice(best, 2, [...groups[best],...groups[best+1]]);
  }
  return groups.filter(g => g.length > 1).map(g => ({low:g[0].price, high:g.at(-1).price, touches:g.length}));
}

// Traded volume per price step. A bar's volume is spread evenly over its low to high, so this is an estimate.
export function volumeByPrice(bars, count = 24) {
  const low = Math.min(...bars.map(b => b.low)), step = (Math.max(...bars.map(b => b.high))-low)/count;
  if (!(step > 0) || !bars.every(b => b.volume >= 0) || !bars.some(b => b.volume)) return [];
  const steps = Array.from({length:count}, (_,k) => ({low:low+k*step, high:low+(k+1)*step, volume:0}));
  for (const b of bars) {
    const from = Math.min(count-1,Math.floor((b.low-low)/step)), to = Math.min(count-1,Math.floor((b.high-low)/step));
    for (let k = from; k <= to; k++) {
      const part = b.high > b.low ? (Math.min(b.high,steps[k].high)-Math.max(b.low,steps[k].low))/(b.high-b.low) : 1;
      steps[k].volume += b.volume*Math.max(0,part);
    }
  }
  return steps;
}

// Only the zones a reader can use now: around the price, and the nearest two on each side.
export function nearest(list, price) {
  return [...list.filter(z => z.high < price).slice(-2).map(z => ({...z,name:'지지'})),
    ...list.filter(z => z.low <= price && z.high >= price).map(z => ({...z,name:'현재가'})),
    ...list.filter(z => z.low > price).slice(0,2).map(z => ({...z,name:'저항'}))];
}

// Heights for labels that would cover each other: from the top, at least `gap` apart and none below `floor`.
export function stacked(heights, gap, floor) {
  const order = heights.map((at,k) => [k,at]).toSorted((a,b) => a[1]-b[1]);
  for (let i = 1; i < order.length; i++) order[i][1] = Math.max(order[i][1],order[i-1][1]+gap);
  for (let i = order.length-1, most = floor; i >= 0; i--, most -= gap) order[i][1] = Math.min(order[i][1],most);
  return order;
}

// Lines and price zones of the given bars only. A wide window needs wider turning points.
export function shapes(bars, price = bars.at(-1).close) {
  const points = turns(bars,Math.max(3,Math.round(bars.length/40)));
  return {trends:['high','low'].map(kind => trend(points,kind)).filter(Boolean), zones:nearest(zones(points),price), profile:volumeByPrice(bars)};
}

// Mean of the daily range in % of the close. Null without n full bars.
export function dailyRange(bars, n = 14) {
  const last = bars.slice(-n);
  return last.length === n && last.every(b => b.close > 0 && b.high >= b.low) ? mean(last.map(b => 100*(b.high-b.low)/b.close)) : null;
}

// The chart's lines below a price at the last bar, nearest first, and why a kind has none there.
// `recent` are the bars that the trend line and the price zones are drawn from.
export function linesBelow(bars, recent, price, most = 5) {
  if (!bars.length || !recent.length || !(price > 0)) return {rows:[],none:[]};
  const {trends,zones:areas} = shapes(recent,price), closes = bars.map(b => b.close), sky = cloud(bars).at(-1);
  const rising = trends.find(t => t.kind === 'low' && t.slope > 0);
  const kinds = [
    ['상승 추세선',[{name:'상승 추세선',price:rising?.at(recent.length-1) ?? null}],'없음'],
    ['구름대',sky ? [{name:'구름대 위쪽',price:Math.max(sky.a,sky.b)},{name:'구름대 아래쪽',price:Math.min(sky.a,sky.b)}] : [],'없음, 자료 부족'],
    ...averages.map(n => [n+'일 평균',[{name:n+'일 평균',price:sma(closes,n).at(-1)}],'없음, 자료 부족']),
    ['지지 가격대',areas.filter(z => z.name !== '저항').map(z => ({name:'지지 가격대',price:z.high})),'없음']];
  const rows = [], none = [];
  for (const [name,all,missing] of kinds) {
    const known = all.filter(l => l.price > 0), under = known.filter(l => l.price < price);
    rows.push(...under);
    if (!under.length) none.push({name,why:!known.length ? missing : name === '지지 가격대' ? '지금 가격이 그 안에 있음' : '가격보다 위에 있음'});
  }
  return {rows:rows.toSorted((a,b) => b.price-a.price).slice(0,most),none};
}
