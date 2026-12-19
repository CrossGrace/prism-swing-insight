import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {POINT_A} from '../dashboard/swing/policy-lab/runtime/point-a.mjs';
import {DECISIONS, generateAgentDecision} from '../tools/agent_daily_decisions.mjs';
import {generateOrderPlan} from '../tools/agent_order_plans.mjs';
import {MACRO, REPORTS} from '../tools/market_intelligence_tables.mjs';
import {createPrismLocalStore, closePrismLocalStores} from '../tools/prism_local_store.mjs';
import {freezePointBCutoff} from '../tools/point_b_cutoff.mjs';

const date = '2025-12-10', ticker = '010060';
const asOf = date + 'T08:20:00.000123+09:00';
const same = '2025-12-09T23:20:00.000123Z';
const later = same.replace('123', '124');
const cutoff = freezePointBCutoff(date, () => asOf);
const policy = {...POINT_A.policy, weights: [35,25,10,10,10,10,0]};

async function setup(t, change = () => {}) {
  const root = mkdtempSync(join(tmpdir(), 'point-b-cutoff-'));
  t.after(() => {
    closePrismLocalStores();
    rmSync(root, {recursive:true, force:true});
  });
  const db = createPrismLocalStore({root});
  const common = {report_date:date, phase:'preopen'};
  const early = same.replace('000123', '000');
  const macro = {...common, captured_at:early, available_at:early, indicators:[
    {id:'X', status:'current', value:1, observedAt:early, availableAt:early},
  ]};
  const company = {...common, ticker, collected_at:same, sections:[
    {id:'company', summary:'fixture', sources:[{publishedAt:same}]},
  ]};
  change(macro, company);
  for (const [table, body] of [[MACRO,macro],[REPORTS,company]])
    await db(table, {on_conflict:'report_date'}, {method:'POST', body});
  const calls = [];
  const fetcher = async (_, options) => {
    const body = JSON.parse(options.body);
    calls.push(JSON.parse(body.input));
    const opinion = {action:'WAIT', rationale:'fixture', evidence_ids:['macro:X'],
      ...(body.text.format.schema.required.includes('weights')
        ? {weights:policy.weights, entryFactor:1, spacingFactor:1, targetFactors:[1,1,1]}
        : {company:'fixture', sector:'fixture', market:'fixture'})};
    return Response.json({status:'completed', output:[{content:[{type:'output_text', text:JSON.stringify(opinion)}]}]});
  };
  return {calls, db, args:{date, ticker, policy, cutoff, store:db, mode:'observed',
    clock:() => Date.parse(same) + 1, key:'fixture', fetcher}};
}

for (const time of [asOf, same]) test('SQLite includes exact boundary ' + time, async t => {
  const {args, calls} = await setup(t, m => {
    m.captured_at = m.available_at = time;
    m.indicators[0].observedAt = m.indicators[0].availableAt = same;
  });
  await generateAgentDecision(args);
  await generateOrderPlan(args);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].marketIntelligence[0].availableAt, time);
});

test('frozen decision accepts a valid millisecond editorial summary', async t => {
  const {args, calls} = await setup(t, m => {
    const time = m.captured_at;
    m.executive_summary = {provider:'Perplexity', generatedAt:time, items:[
      {id:'summary', text:'fixture', sources:[{url:'https://example.invalid/', publishedAt:time}]},
    ]};
  });
  await generateAgentDecision(args);
  assert.equal(calls.length, 1);
  assert.ok(calls[0].evidence.some(item => item.kind === 'macro_summary'));
});

for (const field of ['source', 'value']) test('same-day ' + field + ' change invalidates stored requests before and after restart', async t => {
  const {args, calls, db} = await setup(t, m => { m.indicators[0].source = 'FRED'; });
  await generateAgentDecision(args);
  await generateOrderPlan(args);
  assert.equal(calls.length, 2);
  const [{indicators}] = await db(MACRO);
  indicators[0][field] = field === 'source' ? 'fixture' : 999;
  await db(MACRO, {report_date:'eq.' + date}, {method:'PATCH', body:{indicators}});
  for (const restart of [false, true]) {
    if (restart) closePrismLocalStores();
    for (const generate of [generateAgentDecision, generateOrderPlan])
      await assert.rejects(generate(args), {code:'POINT_B_RECORD_CONFLICT'});
  }
  assert.equal(calls.length, 2);
});

for (const [name, change] of [
  ['macro', m => { m.available_at = later; }],
  ['capture', m => { m.captured_at = later; }],
  ['indicator', m => { m.indicators[0].availableAt = later; }],
  ['summary', m => { m.available_at = same; m.executive_summary = {generatedAt:later, items:[]}; }],
  ['summary citation', m => {
    m.available_at = same;
    m.executive_summary = {generatedAt:same, items:[{text:'fixture', sources:[{publishedAt:later}]}]};
  }],
  ['company availability', (_, c) => { c.available_at = later; }],
  ['company', (_, c) => { c.collected_at = later; }],
  ['section', (_, c) => { c.sections[0].availableAt = later; }],
  ['citation', (_, c) => { c.sections[0].sources[0].publishedAt = later; }],
  ['too precise', m => { m.available_at = same.replace('123', '1234'); }],
  ['unknown offset', (_, c) => { c.collected_at = same.replace('Z', '-00:00'); }],
  ['ambiguous', (_, c) => { c.sections[0].sources[0].publishedAt = same.slice(0,-1); }],
]) test('A1 refuses invalid ' + name + ' before dispatch', async t => {
  const {args, calls} = await setup(t, change);
  await assert.rejects(generateAgentDecision(args), {code:'EVIDENCE_MISSING'});
  assert.equal(calls.length, 0);
});

test('L4 refuses later A1 supporting evidence', async t => {
  const {args, calls, db} = await setup(t);
  const a1 = await generateAgentDecision(args);
  a1.evidence[0].availableAt = later;
  await db(DECISIONS, {on_conflict:'ticker,version,mode,target_date'}, {method:'POST', body:a1});
  await assert.rejects(generateOrderPlan(args), {code:'A1_REQUIRED'});
  assert.equal(calls.length, 1);
});

for (const generate of [generateAgentDecision, generateOrderPlan]) {
  for (const failure of ['missing', 'uncertain', 'wrong representation']) {
    test(generate.name + ' does not retry ' + failure, async t => {
      const {args, calls, db} = await setup(t);
      if (generate === generateOrderPlan) await generateAgentDecision(args);
      calls.length = 0;
      const store = Object.assign(async (table, query, options) => {
        if (failure === 'missing') return [];
        const [row] = await db(table, query, options);
        if (failure === 'uncertain') throw Error('lost commit response');
        return [{...row, request_sha256:'f'.repeat(64)}];
      }, {localRead:db.localRead});
      await assert.rejects(generate({...args, store}), {
        code:failure === 'uncertain' ? 'STORAGE_UNAVAILABLE' : 'POINT_B_RECORD_CONFLICT',
      });
      assert.equal(calls.length, 1);
    });
  }
  for (const [kind, patch] of [['later', {as_of:later}], ['lineage', {packetId:'wrong'}],
    ['wrong request', {request_sha256:'f'.repeat(64)}], ['equivalent', {as_of:same}]]) test(generate.name + ' SQLite race ' + kind, async t => {
    const {args, calls, db} = await setup(t);
    if (generate === generateOrderPlan) await generateAgentDecision(args);
    calls.length = 0;
    const store = Object.assign(async (table, query, options) => {
      if (table === DECISIONS && options?.method === 'POST') {
        await db(table, query, {...options, body:{...JSON.parse(options.body), ...patch}});
      }
      return db(table, query, options);
    }, {localRead:db.localRead});
    const result = generate({...args, store});
    if (kind === 'equivalent') assert.equal((await result).as_of, same);
    else await assert.rejects(result, {code:'POINT_B_RECORD_CONFLICT'});
    if (kind === 'wrong request' || kind === 'lineage') {
      await assert.rejects(generate(args), {code:'POINT_B_RECORD_CONFLICT'});
      closePrismLocalStores();
      const restarted = {...args,clock:()=>Date.parse(date+'T15:00:00+09:00')};
      await assert.rejects(generate(restarted), {code:'POINT_B_RECORD_CONFLICT'});
      if (generate === generateAgentDecision && kind === 'wrong request')
        await assert.rejects(generateOrderPlan(args), {code:'POINT_B_RECORD_CONFLICT'});
    }
    assert.equal(calls.length, 1);
  });
}
