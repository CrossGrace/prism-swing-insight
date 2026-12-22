"""R4 decisions for the live executor. The numbers and rules stay in the paper engine.

The engine replays bars and simulates its own fills, so it cannot be asked "what now" directly. It
does accept a seeded account. Each question here seeds it with the position the broker confirmed and
an empty tape, and reads back the ladder it would submit. No dip, spacing, weight, target, stop or
tick rule is restated in Python. Tests compare ladders with the engine on stored sessions.
"""
from dataclasses import dataclass
import os
from pathlib import Path
import subprocess
import shutil

from mi_service.store import decode, digest, encode, instant, local_day, require
from tools import selected_paper
from tools.pointb_local import NODE

REPO = Path(__file__).resolve().parents[1]
STATE = Path.home()/'.local/state'
R4, ONE_SHARE = 'r4', 'one-share-test'


@dataclass(frozen=True)
class Config:
    """The only place that names a symbol, a policy or a limit."""
    ticker: str = '010060'
    name: str = 'OCI홀딩스'
    policy: str = R4
    day_loss_pct: int = 5
    total_loss_pct: int = 10
    emergency_stop_pct: float | None = None     # off by default; width is under study
    no_buy_dates: tuple = ('2026-12-29', '2026-12-30')
    root: Path = STATE/'prism-live-oci'
    feed: Path = STATE/'prism-feed/latest.json'
    interval: float = 2         # seconds between ticks
    feed_age: float = 15        # latest.json itself
    quote_age: float = 60       # last message for the symbol; quiet minutes are normal
    feed_lost: float = 60       # resting buys are withdrawn after this long without a usable quote
    reconcile_every: float = 30 # with no open order; every tick otherwise
    unknown_wait: float = 30    # an unanswered order must show up in the broker's list by then
    mismatch_wait: float = 15   # the order list and the balance are two separate inquiries
    chase: float = 10           # reprice an all-out exit, or give up the one-share test buy


ENGINE = """
import {readFileSync,mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {R4,replayR4} from './tools/oci_r4.mjs';
import {changes} from './tools/pointb_compare.mjs';
import {pointBPolicy,researchReplay,researchLimit,R4_SIZING} from './tools/point_b_agentic.mjs';
import {liveControl} from './server/handlers/live-policy.mjs';

const p=pointBPolicy(), r4=R4.plan;
// Same mapping as replayMarked() in oci_r4.mjs, which does not accept a seed.
function edits(row) {
  replayR4([row],true);   // validates the answer, the signals and the bars they came from
  const allow=row.answer.action!=='AVOID' && row.answer.risk!=='HIGH';
  return {allow,list:allow?changes(row.signals,r4.hour):[]};
}
const ask={
  costs:()=>({fee:p.fee/1e4,tax:p.tax/1e4,slip:p.slip/1e4}),
  signal:({row})=>edits(row).list.at(-1)?.minute??null,
  ladder({row,seed}) {
    const {allow,list}=edits(row), change=list.at(-1);
    const op={status:allow?'ALLOW':'WAIT',entryDip:r4.dip*row.answer.entryFactor,
      spacing:r4.gap,weights:r4.weight,targets:r4.take};
    const {book}=researchReplay([{...row,bars:[]}],new Map([[row.date,op]]),false,{sizing:R4_SIZING,
      changes:new Map([[row.date,change?[change]:[]]]),execution:'krx-equities-v1',partial:true,seed}).account;
    return {signal:change?.minute??null,anchor:seed.position?.anchor??row.priorCompleteClose,weights:r4.weight,
      buys:book.pending.map(({stage,limit,qty})=>({stage,limit,qty}))};
  },
  exits({avg,qty,stage,sold,age}) {
    const n=r4.take.length-sold;
    return {stop:stage===p.restingDepth?avg*(1-p.stop/100):null,lastDay:age+1>=p.maxHoldDays,
      target:n>0?{stage:sold+1,price:researchLimit(avg*(1+r4.take[sold]/100),true),qty:Math.ceil(qty/n)}:null};
  },
  // estimate() is private to live-policy.mjs. Reach it through a throwaway selection store.
  async capital({ticker,funds}) {
    const dir=mkdtempSync(join(tmpdir(),'prism-capital-'));
    try {
      const store=liveControl(dir,async()=>funds), base={ticker,policy:'r4'};
      await store.update({...base,action:'pin',revision:0,
        sizing:{basis:'equity',percent:100,fixed:null,rounding:'floor'}});
      const {items}=await store.update({...base,action:'on',revision:1});
      const {limit,blocked}=items.find(i=>i.ticker===ticker).estimate;
      return {limit,blocked};
    } finally { rmSync(dir,{recursive:true,force:true}); }
  },
};
const {op,...input}=JSON.parse(readFileSync(0,'utf8'));
console.log(JSON.stringify(await ask[op](input)));
"""


def engine(op, **data):
    run = subprocess.run([NODE if NODE.is_file() else shutil.which("node"), '--no-warnings', '--input-type=module', '-e', ENGINE], cwd=REPO, check=True,
                         input=encode(dict(data, op=op)).encode(), capture_output=True, timeout=15,
                         env={'PATH': os.defpath})
    return decode(run.stdout)


def stored_decision(cfg, at, session):
    """Today's preopen opinion and the hourly signals the paper job has already published.

    Returns None without an opinion. Signals arrive when that job runs (about 12 minutes past the
    hour), later than the minute the paper ledger assumes.
    """
    day = at.date().isoformat()
    item = selected_paper.opinion(selected_paper.HOME, cfg.ticker, day, at)
    if item is None:
        return None
    opened, closing = minutes(session)
    row = dict(date=day, priorCompleteClose=item['priorClose'], sessionStartMinute=opened,
               continuousLast=closing-11, bars=[], signals=[])
    path = selected_paper.folder(selected_paper.HOME, cfg.ticker)/'inputs'/(day+'.json')
    if path.exists():
        saved = selected_paper.read(path)
        require(saved['ticker'] == cfg.ticker and saved['digest'] == digest(saved['row'])
                and local_day(saved['asOf']) == day and instant(saved['asOf']) <= instant(at.isoformat()))
        require(all(saved['row'][k] == row[k] for k in ('date', 'priorCompleteClose',
                                                       'sessionStartMinute', 'continuousLast')))
        row = saved['row']
        minute = at.hour*60+at.minute
        require(all(b['minute'] < minute for b in row['bars']))
        # A revision is only tradable from the next minute.
        row = dict(row, signals=[s for s in row['signals'] if s['at'] < minute])
    return dict(row, answer=item['answer'], ids=item['ids'])


def minutes(session):
    return [int(session[k][:2])*60 + int(session[k][3:5]) for k in ('open', 'close')]
