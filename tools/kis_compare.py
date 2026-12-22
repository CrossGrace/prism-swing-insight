"""R1. Compare verified preopen inputs after the original deadline, outside the paper ledger."""
from datetime import date, datetime
import os
import subprocess
from pathlib import Path

from mi_service.store import KST, decode, encode, instant, require
from tools import kis_titles as k, paper_supplement as supplement, selected_paper as p
from tools.decision_model import WATCH_ROOT
from tools.local_luna import POLICY, decide, sha, write

FIELDS = ('action', 'risk', 'entryFactor', 'spacingFactor', 'targetFactors', 'weights')


def add_titles(inputs, body, code, day, previous):
    """Replay validation instead of trusting the status or hash supplied by a file."""
    received = datetime.fromisoformat(body['receivedAt'])
    cutoff = k.cutoff(day)
    require(code in k.DAILY and received.tzinfo is not None
            and cutoff <= received < cutoff.replace(minute=35))
    flow = body['flows'][0]
    verified = k.packet(code, day, previous, body['titles'], body['numbers'][0]['value'],
                        (flow['foreign'], flow['institution']), live=True, received=received)
    require(k.canonical(verified) == k.canonical(body) and verified['quality']['status'] == 'OK')
    require('PRICE' in inputs and 'KIS_TITLES' not in inputs)
    # Isolate the incremental effect of titles. Other values are identical to the original request.
    return dict(inputs, KIS_TITLES=dict(cutoff=body['cutoff'], titles=body['titles']))


def validate_answer(answer, inputs):
    ids = [key for key in ('PRICE','FRED','INDEX_CLOSE') if key in inputs]
    subprocess.run([p.NODE, '--no-warnings', '--input-type=module', '-e',
                    "import {plan} from './tools/pointb_session.mjs';import {readFileSync} from 'node:fs';"
                    "plan(...JSON.parse(readFileSync(0,'utf8')))"],
                   input=encode([answer, ids]).encode(), capture_output=True, check=True, timeout=10,
                   env={'PATH':os.defpath})


def baseline(code, at, previous):
    day = at.date().isoformat()
    base = supplement.original(WATCH_ROOT, code, day)
    plan = p.opinion(WATCH_ROOT, code, day, at)
    supplemental = plan is None
    if supplemental:
        base = supplement.directory(WATCH_ROOT, code, day)
        plan = supplement.load(WATCH_ROOT, code, day, at)
        require(plan and plan['kind'] == 'PRICE_ONLY')
    require(base.resolve() == base)
    profile = p.checked(plan['decisionModel'])
    req, reply = (p.read(base/name) for name in ('request.json', 'answer.json'))
    prompt = req['prompt']
    require(prompt.startswith(POLICY+'\n') and sha(prompt) == req['input_sha256'] == reply['input_sha256']
            and all(req[key] == reply[key] == profile[key] for key in ('model','effort'))
            and req['start'] == reply['start'] and plan['answer'] == reply['answer']
            and req['web'] is reply['web'] and type(req['web']) is bool
            and (req['web'] or (reply['web_searches'] == 0 and not reply['answer']['links']))
            and instant(day+'T07:30:00+09:00') <= instant(reply['start']) <= instant(reply['end'])
            <= instant(plan['completed']) < instant(day+'T08:50:00+09:00'))
    inputs = decode(prompt.rsplit('\n',1)[1])
    require(prompt.endswith('\n'+encode(inputs)))
    require(plan['ids'] == [key for key in ('PRICE','FRED','INDEX_CLOSE') if key in inputs])
    if code == p.OCI and not supplemental:
        require(set(inputs) <= {'PRICE','FRED','INDEX_CLOSE','PREVIOUS_DECISIONS','REFERENCE','CONTEXT'}
                and 'PREVIOUS_DECISIONS' in inputs)
        require(code == p.OCI and inputs['CONTEXT']['symbol'] == code
                and inputs['CONTEXT']['as_of'] == plan['asOf']
                and instant(day+'T08:40:00+09:00') <= instant(plan['asOf']) <= instant(req['start']))
        dates = [date.fromisoformat(row['date']) for row in inputs['PRICE']]
        require(dates and dates == sorted(set(dates)) and dates[-1].isoformat() == previous)
        for row in inputs.get('PREVIOUS_DECISIONS', []):
            require(date.fromisoformat(row['date']) <= dates[-1]
                    and p.local_day(row['completed']) == row['date']
                    and instant(row['completed']) <= instant(plan['asOf']))
        for key in ('FRED', 'INDEX_CLOSE'):
            for row in inputs.get(key, []):
                require(instant(row['received']) <= instant(plan['asOf'])
                        and date.fromisoformat(row['observationDate']) < at.date())
    else:
        require(set(inputs) == {'PRICE'} and not req['web'] and len(inputs['PRICE']) == 20
                and all(type(row) is list and len(row) == 5
                        and all(type(n) in (int, float) for n in row) for row in inputs['PRICE']))
    validate_answer(plan['answer'], inputs)
    return plan, req, inputs


def compare(root, out, previous, *, clock=lambda:datetime.now(KST), infer=decide):
    at = clock().astimezone(KST)
    day = at.date().isoformat()
    end = at.replace(hour=8, minute=59, second=0, microsecond=0)
    require(end.replace(minute=50) <= at < end)
    dest = out/day
    require(dest.resolve() == dest and root.resolve() == root)
    try:
        dest.mkdir(mode=0o700, parents=True, exist_ok=False)
    except FileExistsError:
        return 'CLAIMED'
    results = {}
    for code in k.DAILY:
        try:
            file = root/day/(code+'.json')
            if not file.exists():
                results[code] = 'MISSING'
                continue
            require(file.resolve() == file)
            body = p.read(file)
            if body['quality']['status'] in ('THIN', 'MISSING'):
                results[code] = body['quality']['status']
                continue
            plan, req, inputs = baseline(code, at, previous)
            evidence = add_titles(inputs, body, code, day, previous)
            now = clock()
            require(at <= now < end)
            folder = dest/code
            # Keep the comparison read-only even when the baseline had web search enabled.
            answer = infer(folder, evidence, model=req['model'], effort=req['effort'],
                           web=False, timeout=min(160, (end-now).total_seconds()))
            require(now <= clock() < end and answer['links'] == [] and answer['evidence_ids']
                    and set(answer['evidence_ids']) <= set(inputs).intersection(('PRICE','FRED','INDEX_CLOSE')))
            validate_answer(answer, inputs)
            changed = {key:[plan['answer'][key], answer[key]] for key in FIELDS
                       if plan['answer'].get(key) != answer.get(key)}
            write(folder/'difference.json', dict(day=day,ticker=code,inputVersion='KIS_COMPARE_V1',
                  decisionEligible=False, original=req['input_sha256'], packet=body['inputHash'],
                  model=req['model'],effort=req['effort'],originalWeb=req['web'],comparisonWeb=False,
                  changed=changed))
            results[code] = 'COMPARED'
        except Exception as exc:
            results[code] = 'FAILED_'+type(exc).__name__
            if isinstance(exc, ValueError) and str(exc).startswith('CODEX_FAILED_'):
                break
    write(dest/'status.json', dict(day=day,results=results,decisionEligible=False))
    return 'PARTIAL' if any(v.startswith('FAILED_') for v in results.values()) else 'DONE'


def main():
    from tools.swing_health import calendar
    os.umask(0o077)
    previous, session = calendar(datetime.now(KST))
    if not session:
        return 0
    state = Path.home()/'.local/state'
    root = Path(os.environ.get('PRISM_KIS_TITLES_ROOT', state/'prism-kis-titles'))
    return int(compare(root, state/'prism-kis-comparison', previous) == 'PARTIAL')


if __name__ == '__main__':
    raise SystemExit(main())
