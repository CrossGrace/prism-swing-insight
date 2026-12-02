// Measure the marked P&L excursion during observed on-position minutes.
// A minute containing a fill cannot establish the extrema before or after that fill.
export function campaignExcursions(sessions, events) {
  const fills = new Map();
  for (const event of events) {
    const timestamp = event.date + 'T' + event.time;
    const atMinute = fills.get(timestamp) ?? [];
    atMinute.push(event);
    fills.set(timestamp, atMinute);
  }

  const campaigns = new Map();
  const open = new Map();
  for (const {date, bars} of sessions) {
    for (const bar of bars) {
      const changed = new Set();
      for (const fill of fills.get(date + 'T' + bar.time) ?? []) {
        const {campaignId, amount, fee, tax, shares} = fill;
        changed.add(campaignId);
        const state = campaigns.get(campaignId) ?? {
          shares: 0, invested: 0, cashFlow: 0, mfePct: null, maePct: null,
        };
        if (fill.side === 'buy') {
          const cost = amount + fee;
          state.shares += shares;
          state.invested += cost;
          state.cashFlow -= cost;
        } else {
          state.shares -= shares;
          state.cashFlow += amount - fee - tax;
        }
        campaigns.set(campaignId, state);
        if (state.shares) open.set(campaignId, state);
        else open.delete(campaignId);
      }
      for (const [id, state] of open) {
        if (changed.has(id)) continue;
        const high = (state.cashFlow + state.shares * bar.high) / state.invested * 100;
        const low = (state.cashFlow + state.shares * bar.low) / state.invested * 100;
        state.mfePct = Math.max(state.mfePct ?? 0, high);
        state.maePct = Math.min(state.maePct ?? 0, low);
      }
    }
  }
  return [...campaigns].map(([id, {mfePct, maePct}]) => ({id, mfePct, maePct}));
}
