// Only PUBLIC indicator values and the configured issuer go to the research provider.
// The parent process handles persistence. This adapter never opens a store.
import {pathToFileURL} from 'node:url';
import {readFileSync} from 'node:fs';
import {writeFile} from 'node:fs/promises';
import {fetchReport, reportSections} from './collect_market_intelligence.mjs';
import {collectMacro, backfillMacro, executiveSummary} from './collect_market_intelligence_macro.mjs';
import {MACRO} from './market_intelligence_tables.mjs';
import {kstDate} from '../dashboard/swing/policy-lab/runtime/macro-context.mjs';

export async function collectReference({session, kind, key, fredKey, clock = () => new Date(), fetcher = fetch}) {
  const startedAt = clock();
  const reportDate = session.date;
  if (!['macro','company'].includes(kind) || reportDate > kstDate(+startedAt)) throw Error('Invalid job');
  const historical = reportDate < kstDate(+startedAt);
  if (kind === 'company') {
    const ticker = '010060';
    const body = await fetchReport({ticker,key,startedAt,reportDate,fetcher,historical,maxTokens:5500});
    const sections = reportSections(body,reportDate);
    const done = clock();
    return {ticker,report_date:reportDate,collected_at:done.toISOString(),provider:'Perplexity',
      phase:historical ? 'reconstructed' : +done < Date.parse(session.marketOpen) ? 'preopen' : 'late',sections};
  }
  let result;
  const store = async (table, query, options) => {
    if (table===MACRO && options?.method==='POST') result=JSON.parse(options.body);
    return [];
  };
  const args = {store,session,key,fredKey,fetcher,clock,maxTokens:4096,log:()=>{}};
  if (historical) {
    await backfillMacro({...args,sessions:[session]});
    result.executive_summary = await executiveSummary({...args,indicators:result.indicators,historical});
    result.captured_at = clock().toISOString();
  } else {
    try {
      await collectMacro({...args,allowLate:true});
    } catch (error) {
      if (!result?.executive_summary) throw error;
    }
  }
  if (!result?.executive_summary?.items?.length || !result.indicators.some(i=>Number.isFinite(i.value)))
    throw Error('Missing macro data');
  return result;
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const [kind, prefix] = process.argv.slice(2);
  const session = JSON.parse(readFileSync(0,'utf8'));
  const key = process.env.PERPLEXITY_API_KEY?.trim();
  const fredKey = process.env.FRED_API_KEY?.trim();
  const fetcher = async (url,init) => {
    const paid = new URL(url).hostname==='api.perplexity.ai';
    if (paid) await writeFile(prefix+'.claim',new Date().toISOString(),{mode:0o600,flag:'wx'});
    const response = await fetch(url,init);
    if (paid && response.ok) {
      const bytes = Buffer.from(await response.clone().arrayBuffer());
      if (bytes.includes(key) || (fredKey && bytes.includes(fredKey))) throw Error('Unsafe reply');
      await writeFile(prefix+'.response',bytes,{mode:0o600,flag:'wx'});
    }
    return response;
  };
  try {
    if (!key || (kind==='macro' && !fredKey)) throw Error('Configuration');
    const row = await collectReference({kind,session,key,fredKey,fetcher});
    process.stdout.write(JSON.stringify(row));
  } catch (error) {
    console.error(/^(FRED HTTP|Perplexity HTTP) \d+/.test(error.message) ? error.message : 'Collection incomplete');
    process.exitCode=1;
  }
}
