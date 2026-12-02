export const money = value => Math.round(value * 100) / 100;

export function buyPrice(open, slipRate) {
  return open * (1 + slipRate);
}

export function sellFill(referencePrice, shares, {feeRate, taxRate, slipRate}) {
  const fillPrice = referencePrice * (1 - slipRate);
  const gross = fillPrice * shares;
  const fee = gross * feeRate;
  const tax = gross * taxRate;
  return {fillPrice, gross, fee, tax, proceeds: gross - fee - tax};
}
