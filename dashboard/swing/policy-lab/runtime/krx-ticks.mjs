// KRX listed common shares: tick schedule (2023-01-25 onward).
// KRX securities-market enforcement rules, article 32(2)(1).
// Not valid for ETF/ETN/ELW or non-KRX instruments.
export function krxTick(price) {
  if (!(Number.isFinite(price)&&price>=1)) throw Error('Invalid KRX price');
  return price<2000?1:price<5000?5:price<20000?10:price<50000?50:price<200000?100:price<500000?500:1000;
}
export function krxLimit(price,side) {
  const tick=krxTick(price);
  if(side==='buy') return Math.floor((price+1e-8)/tick)*tick;
  if(side==='sell') return Math.ceil((price-1e-8)/tick)*tick;
  throw Error('Invalid limit side');
}
