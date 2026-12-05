import {readFileSync} from 'node:fs';
import {marketTimeline, timestamp} from '../dashboard/swing/policy-lab/runtime/v3-market.mjs';
import {experienceTimeline} from '../dashboard/swing/policy-lab/runtime/v3-decisions.mjs';

const [, , file, ticker, at, role, trigger, eventId, variant, extra] = process.argv;
const asOf = timestamp(at);
if (!file || !['010060', '010120'].includes(ticker) || !Number.isFinite(asOf) || !eventId || extra
    || !['market', 'buy', 'sell'].includes(role) || !['rules', 'memory'].includes(variant)
    || !['SESSION_OPEN', 'MARKET_CHANGE', 'BUY_REVIEW', 'POSITION_REVIEW'].includes(trigger)) {
  throw new Error('Usage: node tools/make_swing_v3_snapshot.mjs <evidence.json> <ticker> <as-of-iso> <market|buy|sell> <trigger> <event-id> <rules|memory>');
}
const evidence = JSON.parse(readFileSync(file, 'utf8'));
const snapshot = marketTimeline(evidence.market)(asOf, ticker);
const memories = variant === 'memory' ? experienceTimeline(evidence.experience)(asOf, ticker) : [];
if (variant === 'memory' && !memories.length) throw new Error('No completed experience was available at the snapshot time.');
console.log(JSON.stringify({...snapshot, role, trigger, eventId, memories}));
