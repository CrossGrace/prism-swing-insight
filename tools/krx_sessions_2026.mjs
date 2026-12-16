// KRX KIND 11637 (2026 holiday intervals) and 20261105000216 (KOSPI CSAT).
export const calendarVersion = 'KRX-KOSPI-20260911-20261216-v1';
export const closures = ['2026-09-24', '2026-09-25', '2026-10-05', '2026-10-09'];
export const sessions = [];
for (let ms = Date.parse('2026-09-11'); ms <= Date.parse('2026-12-16'); ms += 86400000) {
  const date = new Date(ms).toISOString().slice(0, 10);
  if (![0, 6].includes(new Date(ms).getUTCDay()) && !closures.includes(date)) sessions.push(date);
}

export function bounds(date) {
  const offset = date === '2026-11-19' ? 60 : 0;
  return {open: 540 + offset, close: 930 + offset, continuousLast: 919 + offset};
}
