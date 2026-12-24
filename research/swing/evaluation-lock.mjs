// The study can propose a manifest. Only a separately committed file can open validation.
import { verify } from './reference.mjs';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
export const freezePath = 'docs/entry-quality-experiments/swing-blind-v2-freeze.json';
export const fixed = Object.freeze(['fixed6','fixed7','fixed8','fixed10']);
export const registered = Object.freeze(['volatility','downtrend','loss7','exposure60','day3','staged',
  'trailing','overnight30','pattern',...fixed]);
const sources = [
  'docs/entry-quality-experiments/swing-blind-v2.md','docs/entry-quality-experiments/swing-blind-v1.md',
  ...['universe.json','universe.py','archive.mjs','validation.mjs','patterns.mjs','reference.mjs',
    'study.mjs','core.mjs','evaluation.mjs','evaluation-input.mjs','evaluation-decisions.mjs','evaluation-lock.mjs']
    .map(name => 'research/swing/'+name),
  'mi_service/dbv1/pattern_v2.py','tools/pointb_patterns.py','tools/point_b_agentic.mjs',
  'tools/oci_preopen.py','tools/kis_titles.py','tools/swing_minute_archive.py','tools/watch_prices.py',
  'tools/swing_feed_protocol.py','tools/display_fred_history.py','mi_service/store.py',
  'mi_service/locate.py','tools/db1_locate.mjs',
  'research/swing_news/e3_subscription.py','research/swing_news/reconstruct.py','research/swing_news/store.py','research/swing_news/history.py',
  'tools/krx_sessions_2026.mjs','dashboard/swing/policy-lab/runtime/point-a.mjs',
  'dashboard/swing/policy-lab/runtime/order-plans.mjs','dashboard/swing/policy-lab/capital-ladder.mjs',
  'tools/pointb_session.mjs','tools/pointb_compare.mjs','research/swing_news/e3.py',
];
export const sha = bytes => createHash('sha256').update(bytes).digest('hex');
export const digest = value => sha(JSON.stringify(value));
export const codeHash = () => digest(sources.map(path => [path,sha(readFileSync(join(root,path)))]));
const valid = hash => typeof hash === 'string' && /^[0-9a-f]{64}$/.test(hash);
const consumed = new WeakMap();

export function readFreeze(bytes, hash, development, code = codeHash()) {
  assert.equal(sha(bytes),hash,'FREEZE_CHANGED');
  const f = JSON.parse(bytes);
  assert(f.version === 'swing-blind-v2' && f.stage === 'development' && f.decisionEligible === false &&
    f.codeHash === code && valid(code) && valid(f.resultHash) && valid(f.manifestHash) && valid(f.scoreHash) &&
    (f.decisionHash === null || valid(f.decisionHash)), 'FREEZE_INVALID');
  assert(development.stage === 'development' && development.decisionEligible === false &&
    valid(f.digest) && f.digest === development.digest && f.inputHash === development.inputHash &&
    f.inputHash === sha(development.input), 'DEVELOPMENT_CHANGED');
  assert.deepEqual(Object.keys(f.selected).sort(),['R4','S1']);
  assert(Object.values(f.selected).every(n => registered.includes(n)), 'UNREGISTERED');
  return f;
}

export function matchProposal(proposal, freeze) {
  const {status,proposed,...report} = proposal;
  assert(status === 'PROPOSED' && digest(report) === freeze.resultHash &&
    JSON.stringify(freeze) === JSON.stringify(JSON.parse(proposed)), 'PROPOSAL_CHANGED');
  for (const field of ['version','stage','decisionEligible','inputHash','digest','scoreHash','decisionHash','expectedHash','manifestHash','codeHash','promotionEligible'])
    assert.equal(report[field],freeze[field],'PROPOSAL_CHANGED');
  for (const family of Object.keys(freeze.selected))
    assert.equal(report.results[family].selected,freeze.selected[family],'SELECTION_CHANGED');
}

// Called by W3 before any validation archives are opened. A crash consumes the attempt, too.
export function consumeClaim(claim, development) {
  assert(claim && typeof claim.commit === 'string' && /^[0-9a-f]{40}$/.test(claim.commit) &&
    valid(claim.hash) && !consumed.has(claim), 'VALIDATION_LOCKED');
  const git = (...args) => execFileSync('git',args,{cwd:root});
  const commit = claim.commit;
  git('merge-base','--is-ancestor',commit,'HEAD');
  assert.equal(git('diff-tree','--no-commit-id','--name-only','-r',commit).toString().trim(),freezePath,
    'SEPARATE_FREEZE_COMMIT_REQUIRED');
  assert.equal(git('diff-tree','--no-commit-id','--name-only','--diff-filter=A','-r',commit)
    .toString().trim(),freezePath,'ORIGINAL_FREEZE_REQUIRED');
  assert.equal(sha(git('show','HEAD:'+freezePath)),claim.hash,'FREEZE_CHANGED');
  git('diff','--quiet',commit,'--',...sources);
  const freeze = readFreeze(git('show',commit+':'+freezePath),claim.hash,development);
  matchProposal(claim.proposal,freeze);
  verify(claim.referenceDir);
  const dir = join(homedir(),'.local/state/prism-swing-blind-v2');
  mkdirSync(dir,{recursive:true,mode:0o700});
  writeFileSync(join(dir,'validation.once'), JSON.stringify({commit,hash:claim.hash}),
    {flag:'wx',mode:0o600,flush:true});
  const history = Object.fromEntries(Object.keys(development.sets).map(ticker =>
    [ticker,digest(development.sets[ticker].learn)]));
  consumed.set(claim,{...freeze,hash:claim.hash,commit,history});
  return true;
}

// Bind the in-memory capability to the exact W3 export before returning it to the caller.
export function bindValidation(claim, snapshot) {
  const frozen = consumed.get(claim);
  assert(frozen && !frozen.validation && snapshot.stage === 'validation' &&
    snapshot.decisionEligible === false && valid(snapshot.digest) &&
    snapshot.inputHash === sha(snapshot.input), 'VALIDATION_LOCKED');
  for (const [ticker,hash] of Object.entries(frozen.history))
    assert.equal(digest(snapshot.sets[ticker].learn),hash,'DEVELOPMENT_CHANGED');
  frozen.validation = {inputHash:snapshot.inputHash,digest:snapshot.digest};
}

export function takeFreeze(claim,snapshot) {
  const freeze = consumed.get(claim);
  assert(freeze?.validation && freeze.validation.inputHash === snapshot.inputHash &&
    freeze.validation.digest === snapshot.digest,'VALIDATION_LOCKED');
  consumed.delete(claim);
  return freeze;
}
