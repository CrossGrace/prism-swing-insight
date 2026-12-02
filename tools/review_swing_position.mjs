import {readFileSync} from 'node:fs';
import {reviewPositionIntent} from '../dashboard/swing/policy-lab/runtime/position-review.mjs';

const [, , file] = process.argv;
if (!file) throw new Error('Usage: node tools/review_swing_position.mjs <review-input.json>');
const {state, intent} = JSON.parse(readFileSync(file, 'utf8'));
console.log(JSON.stringify(reviewPositionIntent(state, intent), null, 2));
