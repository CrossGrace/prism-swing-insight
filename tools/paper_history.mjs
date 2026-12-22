// Frozen, previously published price-only comparisons ending 2026-12-18.
// No minute archive, current preferences, credentials or model calls.
import {createHash} from 'node:crypto';
import {lstat,readFile} from 'node:fs/promises';
import {homedir} from 'node:os';
import {isAbsolute,join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {replayR4,replayS1} from './oci_r4.mjs';
import {stats} from './pointb_session.mjs';

// These are the three input pins in research/swing/reference.mjs. The original
// OCI/SL decisions matched all 66 blind turns for each ticker. Samsung uses
// the separate 111 Astra replies, bound to model #2 in s1-models.json.
const pins={
  '010060':{
    source:'0e4a219a6e48e09173cd03bc9ff62803955a089a2c7226795e9968b67cf90b3c',
    fills:'61763441902ba63177d199f8c9b52bd70b4a09fb9842dc6ea4ec94db7471799a',
    metrics:'05ab11cb75cca9de88c5f9f39901173224334d7ce3059f11b2df46d063b03954',
  },
  '005850':{
    source:'39caa95ebe016862b4dc9f92a673a06bc0873ba67e873e763345e271e4c93146',
    fills:'4eaced15fb33f7cfc80e369177f45aa812ed3b16a6e0b2c0b3faf8fb4896e7a0',
    metrics:'1f6e0b3b648c37058d50dc622151a21d0d08919d7f9cdb229617f76a85667893',
  },
  '005930':{
    source:'a488cba37d14a81dabdb48e757e5d9a25b62326c5b4bb585b48bb04331895695',
    astra:'ab0696eb0c98d13ebd1c6bd3a2d12a8eee8cfed27db1a6e28f733b69eff0641f',
    fills:'31ebb1e8a4f92fd0acd704e5d62aa210b389d3ab71958ae44f63c06b170ecae0',
    metrics:'9e993147fc51c2397ccdfc48deee136fe728095abb342e807b981657ab2b0a14',
  },
};
const digest=data=>createHash('sha256').update(data).digest('hex');
const check=ok=>{if(!ok)throw Error('UNVERIFIED_PAPER_HISTORY');};

async function frozen(root,folder,name,sha) {
  const dir=join(root,folder),path=join(dir,name+'.json');
  check((await lstat(dir)).isDirectory());
  const file=await lstat(path);
  check(file.isFile() && file.size<=5000000);
  const raw=await readFile(path);
  check(digest(raw)===sha);
  return JSON.parse(raw);
}

// Preserve only execution inputs. The engine requires two non-empty text
// fields to validate an opinion, but does not use either for price or size.
export function priceSession(day,opinion) {
  const {date,sessionStartMinute,continuousLast,priorCompleteClose,bars,signals}=day;
  const {action,risk,entryFactor,spacingFactor,weights,targetFactors,evidence_ids,links}=opinion;
  check(evidence_ids.length===1 && evidence_ids[0]==='PRICE' && links.length===0 &&
    opinion.rationale?.trim() && opinion.warning?.trim());
  check(continuousLast-sessionStartMinute===379 && bars.at(-1)?.minute===continuousLast &&
    bars.every((b,i)=>Number.isInteger(b.minute) && b.minute>=sessionStartMinute &&
      (!i || b.minute>bars[i-1].minute)));
  return {date,sessionStartMinute,continuousLast,priorCompleteClose,
    gaps:continuousLast-sessionStartMinute+1-bars.length,
    bars:bars.map(({minute,open,high,low,close,volume})=>({minute,open,high,low,close,volume})),
    signals:signals.map(({at,status,close,methods})=>status==='MISSING'?{at,status}:
      {at,status,close,methods:{pattern:[methods.pattern[0]],rebound:[methods.rebound[0]]}}),
    ids:['PRICE'],answer:{action,risk,entryFactor,spacingFactor,weights,targetFactors,
      evidence_ids:['PRICE'],links:[],rationale:'[redacted]',warning:'[redacted]'}};
}

export async function historicalRows(ticker,env=process.env) {
  try {
    check(typeof ticker==='string' && Object.hasOwn(pins,ticker));
    const root=env.PRISM_PAPER_HISTORY_ROOT??join(homedir(),'.local','state');
    check(isAbsolute(root) && (await lstat(root)).isDirectory());
    const pin=pins[ticker];
    const source=await frozen(root,'prism-r4-review-20261221',ticker,pin.source);
    const answers=pin.astra?await frozen(root,'prism-samsung-astra-20261221','answers',pin.astra):null;
    const rows=source.map(d=>priceSession(d,answers?answers[d.date]:d.answer));
    check(rows.length===(answers?111:66) && rows.at(-1).date==='2026-12-18');
    const run=answers?replayS1(ticker,rows):replayR4(rows);
    check(!run.decisionEligible && run.account.shares===0 && !run.invalidDates?.length &&
      digest(JSON.stringify(run.events))===pin.fills &&
      digest(JSON.stringify(stats(rows,run)))===pin.metrics);
    const decisionModel=answers?{model:'gpt-6.3-astra',effort:'low',revision:0}:
      {model:'gpt-6-luna',effort:'max',revision:0};
    return {rows,decisionModel};
  } catch {
    throw Error('UNVERIFIED_PAPER_HISTORY');
  }
}

if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  try {
    check(process.argv.length===3);
    process.stdout.write(JSON.stringify(await historicalRows(process.argv[2]))+'\n');
  } catch {
    console.error('UNVERIFIED_PAPER_HISTORY');
    process.exitCode=1;
  }
}
