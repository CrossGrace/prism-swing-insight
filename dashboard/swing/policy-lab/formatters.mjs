export function ratioLabel(value) {
  return Number.isFinite(value) ? value.toFixed(2) : '—';
}
