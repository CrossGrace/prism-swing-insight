// Only PUBLIC indicator values and the configured issuer go to the research provider.
// The parent process handles persistence. This adapter never opens a store.
import {pathToFileURL} from 'node:url';
import {readFileSync} from 'node:fs';
import {writeFile} from 'node:fs/promises';
import {fetchReport, reportSections} from './collect_market_intelligence.mjs';
import {collectMacro, backfillMacro, executiveSummary} from './collect_market_intelligence_macro.mjs';
import {readIndexCloses} from './swing_index_cache.mjs';
import {MACRO} from './market_intelligence_tables.mjs';
import {kstDate} from '../dashboard/swing/policy-lab/runtime/macro-context.mjs';

// FRED's rolling calendar has a release date, not necessarily a publication date.
// Extract only explicit US Central morning rows that still fall on the Korean report day.
const releases = new Set(['Chicago Fed National Activity Index', 'Consumer Price Index',
  'Producer Price Index', 'Employment Situation', 'Gross Domestic Product', 'Personal Income and Outlays',
  'Advance Monthly Sales for Retail and Food Services', 'Industrial Production and Capacity Utilization',
  'Unemployment Insurance Weekly Claims Report', 'SOFR Averages and Index Data', 'Federal Funds Data']);

export function calendarEvents(body, links, date, started) {
  const noon = new Date(date + 'T12:00:00Z');
  const heading = noon.toLocaleDateString('en-US', {timeZone:'UTC', weekday:'long', month:'long',
    day:'numeric', year:'numeric'}).replace(',', '');
  const hourAtNoon = timeZone => Number(noon.toLocaleTimeString('en-US', {timeZone,hour:'2-digit',hourCycle:'h23'}));
  const toSeoul = hourAtNoon('Asia/Seoul') - hourAtNoon('America/Chicago');
  const results = body.output.filter(x => x.type === 'search_results').flatMap(x => x.results ?? []);
  for (const raw of results) {
    const link = links.get(raw.id);
    if (!link || results.filter(x => x.id === raw.id).length !== 1 || typeof raw.snippet !== 'string') continue;
    const url = new URL(link.url);
    if (!['https://fred.stlouisfed.org','https://alfred.stlouisfed.org'].includes(url.origin)
        || url.pathname !== '/releases/calendar' || (raw.date && !link.date)
        || (raw.last_updated && (!/^\d{4}-\d{2}-\d{2}$/.test(raw.last_updated) || raw.last_updated > date))
        || (raw.published_at && (!link.publishedAt || Date.parse(link.publishedAt) > +started))) continue;
    const lines = raw.snippet.split(/\r?\n/).map(line => line.trim());
    const start = lines.findIndex(line => line === '|' + heading + '||' || line === '|' + heading + '| |');
    if (start < 0) continue;
    const entries = new Set();
    for (const line of lines.slice(start + 1)) {
      const row = /^\|([^|]*)\|([^|]+)\|$/.exec(line);
      if (!row || !row[2].trim() || !/^(?: |N\/A|\d{1,2}:\d{2} [ap]m)$/.test(row[1])) break;
      const time = /^(1[0-2]|[1-9]):([0-5]\d) am$/.exec(row[1]);
      if (!time || !releases.has(row[2])) continue;
      const hour = Number(time[1]) % 12 + toSeoul;
      if (hour < 24) entries.add(row[2] + ' ' + hour + ':' + time[2] + ' KST');
    }
    if (entries.size) return {id:'events',text:date + ' 발표 예정 항목은 ' + [...entries].slice(0, 4).join(', ') + '입니다.',
      sources:[link],indicatorIds:[]};
  }
}

// Build the preopen model input only. Preserve the original job's FRED array and vintages.
async function preopenCloses(root, session, indicators, started) {
  if (+started >= Date.parse(session.marketOpen)) return null;
  const asOf = started.toISOString();
  const cache = root ? await readIndexCloses(root, asOf) : null;
  const rows = [], fallback = {};
  for (const id of ['SP500','NASDAQCOM','VIXCLS']) {
    const fred = indicators.find(item => item.id === id && item.value !== null);
    const close = cache?.series[id].rows.find(row => row.date <= session.usSession);
    if (!close || (fred && (fred.observationDate > close.date
        || (fred.observationDate === close.date && close.source === 'FRED')))) {
      fallback[id] = fred ? 'FRED' : 'MISSING';
      continue;
    }
    rows.push({id, value:close.value, unit:'pt', observationDate:close.date, source:close.source,
      received:close.received, status:close.date === session.usSession ? 'current' : 'stale'});
  }
  return {asOf, checkedAt:cache?.checkedAt ?? null, rows, fallback};
}

export async function collectReference({session, kind, key, fredKey, clock = () => new Date(), fetcher = fetch, displayRoot}) {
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
      await collectMacro({...args,allowLate:true,calendarEvents,
        preopenIndices:(indicators, started) => preopenCloses(displayRoot, session, indicators, started)});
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
    const row = await collectReference({kind,session,key,fredKey,fetcher,displayRoot:process.env.PRISM_DISPLAY_FRED_ROOT});
    process.stdout.write(JSON.stringify(row));
  } catch (error) {
    console.error(/^(FRED HTTP|Perplexity HTTP) \d+/.test(error.message) ? error.message : 'Collection incomplete');
    process.exitCode=1;
  }
}
