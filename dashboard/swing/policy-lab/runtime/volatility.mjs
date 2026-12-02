// PRISM decision_snapshot uses the mean of 14 true ranges, starting with the
// second completed bar because the first bar has no prior closing price.
export function createAtr14Tracker() {
  let previousClose = null;
  const ranges = [];
  return bar => {
    const trueRange = previousClose === null ? null
      : Math.max(bar.high - bar.low, Math.abs(bar.high - previousClose), Math.abs(bar.low - previousClose));
    previousClose = bar.close;
    if (trueRange !== null) {
      ranges.push(trueRange);
      if (ranges.length > 14) ranges.shift();
    }
    const atr14 = ranges.length === 14 ? ranges.reduce((sum, value) => sum + value, 0) / 14 : null;
    return {trueRange, atr14};
  };
}
