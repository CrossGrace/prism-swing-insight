// An E3 worker can run over multiple evenings without receiving minute data,
// signals, strategy results, positions or the validation capability.
import assert from 'node:assert/strict';
import { codes } from './archive.mjs';
import { digest,sha } from './evaluation-lock.mjs';
import { readFileSync } from 'node:fs';

const registry = JSON.parse(readFileSync(new URL('./universe.json',import.meta.url)));
export const research = registry.symbols.filter(r => r.archive === 'research' && r.roles.join() === 'research' && r.status === 'pending')
  .map(r => r.ticker).sort();
assert(codes.length === 3 && research.length === 3 && registry.symbols.length === 6 &&
  new Set([...codes,...research]).size === 6 && registry.symbols.every(row => row.roles.includes('research')),
  'UNIVERSE_CHANGED');
const isHash = x => typeof x === 'string' && /^[0-9a-f]{64}$/.test(x);
const isCommit = x => typeof x === 'string' && /^[0-9a-f]{40}$/.test(x);
export const arms = ['price','priceNews','maskedPriceNews'];
const key = r => r.ticker+'/'+r.day+'/'+r.arm;
function scope(stage, frozenSha) {
  assert((stage === 1 && frozenSha === null) || (stage === 2 && isCommit(frozenSha)),'E3_FREEZE');
  return stage === 1 ? codes : research;
}

export function manifestBytes(snapshot,frozenSha) {
  const stage = snapshot.stage === 'development' ? 1 : snapshot.stage === 'validation' ? 2 : null;
  const tapes = {};
  for (const ticker of scope(stage,frozenSha)) {
    const all = stage === 1 ? snapshot.sets[ticker].learn : snapshot.sets[ticker].validation;
    tapes[ticker] = all.map(({date,priorCompleteClose},i) =>
      ({date,priorCompleteClose:i ? priorCompleteClose ?? null : null}));
  }
  return Buffer.from(JSON.stringify({version:'swing-e3-input-v1',stage,decisionEligible:false,
    frozenSha,inputHash:snapshot.inputHash,digest:snapshot.digest,tapes}));
}

export function exportE3Input(snapshot,report) {
  assert(snapshot.stage === report.stage && snapshot.decisionEligible === false &&
    snapshot.inputHash === report.inputHash && snapshot.digest === report.digest &&
    report.decisionEligible === false && report.version === 'swing-blind-v2','REPORT_SCOPE');
  const bytes = manifestBytes(snapshot,report.freezeCommit ?? null);
  assert.equal(sha(bytes),report.manifestHash,'MANIFEST_CHANGED');
  return bytes;
}

export function manifestBook(stage,proof) {
  const {manifest,manifestHash,frozenSha} = proof;
  assert.equal(sha(manifest),manifestHash,'MANIFEST_CHANGED');
  const m = JSON.parse(manifest);
  const targets = scope(stage,frozenSha);
  assert(m.version === 'swing-e3-input-v1' && m.stage === stage && m.decisionEligible === false &&
    m.frozenSha === frozenSha && isHash(m.inputHash) && isHash(m.digest),'MANIFEST_SCOPE');
  assert.deepEqual(Object.keys(m.tapes).sort(),targets,'MANIFEST_SYMBOLS');
  return targets.map(ticker => ({ticker,days:m.tapes[ticker].slice(61),warmup:m.tapes[ticker].slice(0,61)}));
}

function histories(book,stage,proof) {
  const tapes = manifestBook(stage,proof);
  const prices = new Map();
  assert.deepEqual(book.map(t => t.ticker).sort(),tapes.map(t => t.ticker));
  for (const {ticker,warmup,days} of tapes) {
    const other = book.find(t => t.ticker === ticker);
    const all = [...warmup,...days];
    const actual = [...other.warmup,...other.days];
    assert(actual.length === all.length && warmup.length === 61 && days.length &&
      all.every((row,i) => actual[i].date === row.date &&
        (i === 0 || actual[i].priorCompleteClose === row.priorCompleteClose)),'PRICE_MISMATCH');
    for (let i=61;i<all.length;i++) {
      const dates = all.slice(i-61,i).map(d => d.date);
      const closes = all.slice(i-60,i+1).map(d => d.priorCompleteClose);
      if (closes.every(p => Number.isSafeInteger(p) && p > 0))
        prices.set(ticker+'/'+all[i].date,digest([ticker,all[i].date,dates,closes]));
    }
  }
  return prices;
}

function received(row) {
  const stamp = row.receivedAt;
  if (typeof stamp !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,6})?\+09:00$/.test(stamp)) return false;
  const at = Date.parse(stamp);
  return at >= Date.parse('2026-12-22T00:00:00+09:00') && at >= Date.parse(row.cutoff) &&
    at <= Date.now() && new Date(at+9*3600000).toISOString().slice(0,19) === stamp.slice(0,19);
}

// expectedRows comes from a separate Python recomputation of the prompt and
// quality-checked C3 packet, never from the model response or its transport hash.
export function readDecisions(book,stage,bytes,expected,proof) {
  const result = Object.fromEntries(arms.map(k => [k,new Map()]));
  if (bytes == null && expected == null) return result;
  assert.equal(sha(bytes),expected,'DECISIONS_CHANGED');
  if (!proof) return {...result,invalid:true};
  assert.equal(sha(proof.expectedRows),proof.expectedHash,'EXPECTED_CHANGED');
  const prices = histories(book,stage,proof);
  const rows = JSON.parse(bytes), expectedRows = JSON.parse(proof.expectedRows);
  assert(Array.isArray(rows) && Array.isArray(expectedRows),'INVALID_DECISIONS');
  const reference = new Map(expectedRows.map(r => [key(r),r]));
  assert(rows.length === reference.size && rows.length === expectedRows.length,'EXPECTED_SCOPE');
  const seen = new Set();
  for (const row of rows) {
    const {day,ticker,arm,status,action} = row;
    const id = ticker+'/'+day;
    const ref = reference.get(key(row));
    assert(ref && prices.has(id) && arms.includes(arm) && !result[arm].has(id) &&
      row.stage === stage && (stage === 2 || arm === 'price') && row.version === 1 && row.decisionEligible === false &&
      row.origin === 'reconstructed' && row.cutoff === day+'T08:33:00+09:00','DECISION_SCOPE');
    assert(row.priceHash === prices.get(id) && row.frozenSha === proof.frozenSha &&
      row.manifestHash === proof.manifestHash && row.inputHash === ref.inputHash && isHash(row.inputHash) &&
      row.newsHash === ref.newsHash && (arm === 'price' ? row.newsHash === null : isHash(row.newsHash)),
      'DECISION_BINDING');
    const mark = ticker+'/'+arm+'/'+row.inputHash;
    assert(!seen.has(mark),'REPEATED_INPUT');
    seen.add(mark);
    if (arm === 'maskedPriceNews')
      assert(row.newsHash === reference.get(id+'/priceNews')?.newsHash,'UNPAIRED_NEWS');
    const ok = status === 'OK' && ['ALLOW','WAIT','AVOID'].includes(action) &&
      row.model === 'gpt-6-luna' && row.effort === 'max' && row.inputVersion === 'swing-blind-v2-e3-v2' &&
      received(row);
    result[arm].set(id,ok ? action : null);
  }
  return result;
}
