export function candles(series) {
  const result = [];
  let previous = '';
  for (const [date, bars] of series) {
    if (!/^\d{4}-\d\d-\d\d$/.test(date) || new Date(date).toJSON()?.slice(0, 10) !== date) return [];
    const day = new Date(date);
    day.setUTCDate(day.getUTCDate() - (day.getUTCDay() + 6) % 7);
    for (const [time, open, high, low, close] of bars) {
      const key = date + time;
      if (!/^(?:[01]\d|2[0-3])[0-5]\d00$/.test(time) || key <= previous
          || ![open, high, low, close].every(Number.isFinite) || low <= 0
          || low > Math.min(open, close) || high < Math.max(open, close)) return [];
      previous = key;
      result.push({key, date, week: day.toISOString().slice(0, 10), open, high, low, close});
    }
  }
  return result;
}

export function groupBars(minutes, frame) {
  if (frame === 'key') return minutes;
  const groups = [];
  for (const bar of minutes) {
    const last = groups.at(-1);
    if (last?.[frame] !== bar[frame]) groups.push({...bar});
    else {
      last.high = Math.max(last.high, bar.high);
      last.low = Math.min(last.low, bar.low);
      last.close = bar.close;
    }
  }
  return groups;
}

export function eventKey(row) {
  if (row.kind === 'exit') return row.exitDate + String(row.exit);
  // Opening orders have no submission time. Mark activation only, never fillTime.
  if (row.kind === 'order' && !row.time && Number.isInteger(row.activeMinute)
      && row.activeMinute >= 0 && row.activeMinute < 1440) {
    const pad = n => String(n).padStart(2, '0');
    return row.date + pad(Math.floor(row.activeMinute / 60)) + pad(row.activeMinute % 60) + '00';
  }
  return row.date + String(row.time);
}

export function selectionLoader(render, fail, request = fetch) {
  let current;
  return async params => {
    current?.abort();
    const controller = current = new AbortController();
    try {
      const response = await request('/api/gui/v1/snapshot?' + new URLSearchParams(params),
        {method: 'GET', signal: controller.signal, credentials: 'same-origin', redirect: 'error', cache: 'no-store'});
      if ([401, 403].includes(response.status) || response.headers.get('content-type')?.includes('text/html'))
        throw Error('auth');
      if (!response.ok) throw Error('not-ready');
      const data = await response.json();
      if (data.ticker !== params.ticker || data.view !== params.view || params.run && data.selected !== params.run)
        throw Error('mismatch');
      if (controller === current) render(data);
    } catch (error) {
      if (controller === current) fail(error.message);
    }
  };
}
