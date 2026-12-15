import {timestamp} from './v3-market.mjs';

export const kstDate = at => new Date(at + 9 * 3_600_000).toISOString().slice(0, 10);

export function monthStart(day) {
  const end = new Date(day + 'T00:00:00Z');
  const start = new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth() - 1, 1));
  const last = new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth(), 0)).getUTCDate();
  start.setUTCDate(Math.min(last, end.getUTCDate()));
  return start.toISOString().slice(0, 10);
}

function acquiredBefore(row, asOf) {
  const captured = timestamp(row?.captured_at);
  const available = timestamp(row?.available_at);
  const open = Date.parse(row?.report_date + 'T09:00:00+09:00');
  return Number.isFinite(available) && row?.phase === 'preopen' && kstDate(available) === row.report_date && captured <= available && available < open && available <= asOf;
}

export function companyAvailability(row) {
  return Object.hasOwn(row, 'available_at') || row.intakeId || row.sourceClass === 'observed'
    ? row.available_at : row.collected_at;
}

export function macroTimeline(rows = [], reports = []) {
  const byDay = new Map();
  for (const row of rows) {
    if (!acquiredBefore(row, Infinity)) continue;
    if (!byDay.has(row.report_date)) byDay.set(row.report_date, []);
    byDay.get(row.report_date).push(row);
  }
  for (const [date, entries] of byDay) {
    byDay.set(date, entries
      .sort((a, b) => timestamp(b.available_at) - timestamp(a.available_at)
        || Number(Boolean(b.executive_summary)) - Number(Boolean(a.executive_summary))));
  }
  const dates = [...byDay.keys()].filter(Boolean).sort();
  return (asOf, ticker) => {
    const day = kstDate(asOf);
    const start = monthStart(day);
    const snapshot = byDay.get(day)?.find(row => acquiredBefore(row, asOf)) ?? null;
    const summaries = dates.filter(date => date >= start && date <= day).flatMap(date => {
      const entry = byDay.get(date).find(row => acquiredBefore(row, asOf)
        && timestamp(row.executive_summary?.generatedAt) <= timestamp(row.available_at));
      return entry ? [{date, availableAt: entry.available_at, summary: entry.executive_summary}] : [];
    });
    const company = reports.find(row => row.ticker === ticker && row.report_date === day && row.phase === 'preopen'
      && acquiredBefore({...row, captured_at: row.collected_at,
        available_at: companyAvailability(row)}, asOf)) ?? null;
    return {date: day, ticker, asOf: new Date(asOf).toISOString(), today: snapshot,
      executiveSummaries: summaries, summaryDays: summaries.length, company};
  };
}
