const chart = document.querySelector('#chart');
const pan = document.querySelector('#chart-pan');
const zoomIn = document.querySelector('#zoom-in');
const zoomOut = document.querySelector('#zoom-out');
const reset = document.querySelector('#zoom-reset');
const caption = document.querySelector('#chart-period');
const price = new Intl.NumberFormat('ko-KR', {maximumFractionDigits: 2});
let redraw;
new ResizeObserver(() => redraw?.()).observe(chart);

function glyph(tag, attributes, label) {
  const element = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, value);
  if (label !== undefined) element.textContent = label;
  return element;
}

function shortTime(time) {
  return time.slice(0, 2) + ':' + time.slice(2, 4);
}

export function showChart(series, trades, selectMarker) {
  const points = series.flatMap(([date, bars]) => bars.map(([time, close]) => ({date, time, close})));
  const indexByTime = new Map(points.map(({date, time}, index) => [date + time, index]));
  const tradesByPoint = trades.flatMap((trade, index) => [
    {trade, index, side: 'buy', time: trade.entry, fill: trade.buy},
    {trade, index, side: 'sell', time: trade.exit, fill: trade.sell},
  ]).map(marker => ({...marker, point: indexByTime.get(marker.trade.date + marker.time)}));
  const minSize = Math.min(15, points.length);
  let size = Math.min(points.length, 390);
  let start = points.length - size;
  let active;

  redraw = () => {
    const width = Math.max(280, chart.clientWidth || 900);
    const height = chart.clientHeight || 300;
    const left = 12;
    const right = width - 74;
    const top = 26;
    const bottom = height - 35;
    chart.setAttribute('viewBox', [0, 0, width, height].join(' '));
    const end = start + size;
    const sample = points.slice(start, end);
    const visibleTrades = tradesByPoint.filter(({point}) => point >= start && point < end);
    let low = Infinity;
    let high = -Infinity;
    for (const value of [...sample.map(({close}) => close), ...visibleTrades.map(({fill}) => fill)]) {
      low = Math.min(low, value);
      high = Math.max(high, value);
    }
    const padding = Math.max((high - low) * 0.08, 1);
    low -= padding;
    high += padding;
    const x = index => left + (right - left) * index / Math.max(1, size - 1);
    const y = value => bottom - (bottom - top) * (value - low) / (high - low);
    const nodes = [];
    for (let i = 0; i <= 4; i++) {
      const level = low + (high - low) * i / 4;
      nodes.push(glyph('line', {x1: left, x2: right, y1: y(level), y2: y(level), class: 'grid'}));
      nodes.push(glyph('text', {x: right + 7, y: y(level) + 4, class: 'axis'}, price.format(level)));
    }
    const stride = Math.max(1, Math.floor(size / (width * 2)));
    const path = [];
    for (let i = 0; i < size; i += stride) path.push(x(i) + ',' + y(sample[i].close));
    path.push(x(size - 1) + ',' + y(sample.at(-1).close));
    nodes.push(glyph('polyline', {points: path.join(' '), class: 'line'}));

    for (const marker of visibleTrades) {
      const {side, trade, time, fill, point} = marker;
      const px = x(point - start);
      const py = y(fill);
      const delta = side === 'buy' ? 10 : -10;
      const label = trade.date + ' ' + shortTime(time) + ' ' + (side === 'buy' ? '매수 ' : '매도 ') + price.format(fill) + '원';
      const element = glyph('polygon', {
        points: [px + ',' + py, (px - 6) + ',' + (py + delta), (px + 6) + ',' + (py + delta)].join(' '),
        role: 'button', tabindex: '0', 'aria-label': label, 'aria-pressed': String(active === marker), class: side,
      });
      element.append(glyph('title', {}, label));
      const activate = () => {
        chart.querySelector('[aria-pressed=true]')?.setAttribute('aria-pressed', 'false');
        active = marker;
        element.setAttribute('aria-pressed', 'true');
        selectMarker(marker);
      };
      element.addEventListener('click', activate);
      element.addEventListener('keydown', event => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          activate();
        }
      });
      nodes.push(element);
    }

    const labels = width < 450 ? 2 : 4;
    for (let i = 0; i <= labels && size > 1; i++) {
      const index = Math.floor((size - 1) * i / labels);
      const {date, time} = sample[index];
      const anchor = i === 0 ? 'start' : i === labels ? 'end' : 'middle';
      const text = sample[0].date === sample.at(-1).date ? shortTime(time) : date.slice(5);
      nodes.push(glyph('text', {x: x(index), y: height - 12, 'text-anchor': anchor, class: 'axis'}, text));
    }
    chart.replaceChildren(...nodes);
    caption.textContent = sample[0].date + ' ' + shortTime(sample[0].time) + ' ~ '
      + sample.at(-1).date + ' ' + shortTime(sample.at(-1).time);
    pan.max = points.length - size;
    pan.value = start;
    pan.disabled = points.length === size;
    zoomIn.disabled = size <= minSize;
    zoomOut.disabled = reset.disabled = size >= points.length;
  };

  function zoom(next, anchor = 0.5) {
    const adjusted = Math.max(minSize, Math.min(points.length, next));
    if (adjusted === size) return;
    start = Math.max(0, Math.min(points.length - adjusted, Math.round(start + (size - adjusted) * anchor)));
    size = adjusted;
    redraw();
  }

  pan.oninput = () => {
    start = Number(pan.value);
    redraw();
  };
  zoomIn.onclick = () => zoom(Math.floor(size / 2));
  zoomOut.onclick = () => zoom(size * 2);
  reset.onclick = () => zoom(points.length);
  chart.onwheel = event => {
    if (!event.ctrlKey) return;
    event.preventDefault();
    const bounds = chart.getBoundingClientRect();
    const anchor = Math.max(0, Math.min(1, (event.clientX - bounds.left) / bounds.width));
    zoom(event.deltaY > 0 ? size * 2 : Math.floor(size / 2), anchor);
  };
  redraw();
}
