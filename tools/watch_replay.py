"""Run isolated, date-ordered masked PRICE comparisons. No live trading interfaces."""
import argparse
import os
from pathlib import Path
import re
import subprocess

from mi_service.store import digest, encode, require
from tools.local_luna import EFFORT, MODEL, POLICY, decide, sha, write
from tools.pointb_blind import packet
from tools.watch_replay_minutes import BASE, START, END, SPLIT, coverage, lock_folder, now, read, save, schedule

NODE = Path.home()/'.local/lib/node-v22.24.0/bin/node'
REPO = Path(__file__).resolve().parent.parent
OCI = Path.home()/'.local/state/prism-pointb-pattern-20261219'
CHECK = """import {plan} from './tools/pointb_session.mjs';
import {readFileSync} from 'node:fs';
plan(JSON.parse(readFileSync(0,'utf8')),['PRICE']);"""


def check_answer(answer):
    require(answer['evidence_ids'] == ['PRICE'] and answer['links'] == [])
    subprocess.run([NODE, '--input-type=module', '-e', CHECK], input=encode(answer).encode(),
                   cwd=REPO, check=True, capture_output=True, timeout=10)


def verified(folder, evidence, seen):
    require(not folder.is_symlink() and not (folder/'answer.json').is_symlink()
            and not (folder/'request.json').is_symlink())
    if not (folder/'answer.json').is_file() or not (folder/'request.json').is_file():
        raise RuntimeError('REQUEST_STATE_UNKNOWN')
    original = read(folder/'request.json')
    result = read(folder/'answer.json')
    prompt = original['prompt']
    require(sha(prompt) == original['input_sha256'] == result['input_sha256'])
    require(all(original[k] == result[k] for k in ('start', 'model', 'effort', 'web')))
    require(prompt.startswith(POLICY+'\n') and prompt.endswith('\n'+encode(evidence)))
    require(result['model'] == MODEL and result['effort'] == EFFORT and result['web_searches'] == 0)
    require(not result['web'] and result['thread'] not in seen and not result['answer']['links'])
    seen.add(result['thread'])
    return result['answer']


def summarize(rows):
    active = [b for b in rows if b[5]>0]
    require(active)
    return [active[0][1], max(b[2] for b in active), min(b[3] for b in active),
            active[-1][4], sum(b[5] for b in active)]


def prefix(root, days, ticker):
    sessions = []
    for d, opening, _ in days:
        page = root/'receipts'/f'{d}.json'
        if not page.exists():
            break
        wrapped = read(page)
        item = wrapped['data']
        require(item['date'] == d and item['ticker'] == ticker and item['first'] == opening
                and item['source'] == 'KIS' and digest(item) == wrapped['sha256'])
        sessions.append([d,item['rows']])
    return sessions


def state(ticker, days, count, bars):
    return dict(version=1, ticker=ticker, mode='PRICE_ONLY_RESEARCH', decisionEligible=False,
                status='RUNNING', updated=now(), days=len(days), validationStart=SPLIT,
                completed=count, expected=len(days)-1, coverage=coverage(bars,days[:len(bars)]),
                **{'from':START, 'to':END})


def recover_request(blind, day, evidence):
    # Explicit manual resolution only. Never spend a second retry on an ambiguous request.
    folder = blind/day
    archive = blind/'interrupted'/day
    require(folder.is_dir() and not folder.is_symlink() and not archive.exists())
    require({f.name for f in folder.iterdir()} == {'request.json'})
    original = read(folder/'request.json')
    prompt = original['prompt']
    require(sha(prompt) == original['input_sha256'] and prompt.startswith(POLICY+'\n')
            and prompt.endswith('\n'+encode(evidence)) and not original['web'])
    archive.parent.mkdir(mode=0o700, exist_ok=True)
    require(not archive.parent.is_symlink() and archive.parent.resolve() == blind.resolve()/'interrupted')
    folder.rename(archive)


def dispatch(ticker, root, days, limit, recover=None):
    blind = root/'blind'
    blind.mkdir(mode=0o700, exist_ok=True)
    require(not blind.is_symlink() and not blind.stat().st_mode & 0o077)
    pin = dict(ticker=ticker, dates=digest(days), policy=sha(POLICY), model=MODEL,
               effort=EFFORT, mode='masked-price-only')
    lock = blind/'pin.json'
    if not lock.exists():
        write(lock,pin)
    require(read(lock) == pin)
    sessions = prefix(root, days, ticker)
    seen, history, answers = set(), [], {}
    status = state(ticker, days, 0, sessions)
    try:
        dispatched = 0
        for i,(day, _, _) in enumerate(days):
            if i:
                if len(sessions) < len(days):
                    sessions = prefix(root, days, ticker)
                if len(sessions) < i:
                    break
                history.append(summarize(sessions[i-1][1]))
                evidence = packet(history)
                folder = blind/day
                if day == recover:
                    require(dispatched < limit)
                    recover_request(blind, day, evidence)
                if not folder.exists():
                    if dispatched >= limit:
                        break
                    status = state(ticker, days, len(seen), sessions)
                    save(root/'simulation.json', dict(status, current=day))
                    print('PRICE', day, 'dispatched', flush=True)
                    decide(folder, evidence)
                    dispatched += 1
                answer = verified(folder, evidence, seen)
                check_answer(answer)
                answers[day] = answer
                print('PRICE', day, 'verified', len(answers), flush=True)
        sessions = prefix(root, days, ticker)
        status = state(ticker, days, len(answers), sessions)
        if len(sessions) < len(days):
            status['status'] = 'COLLECTING'
        elif len(answers) < len(days)-1:
            status['status'] = 'PAUSED'
        save(root/'simulation.json', status)
        return answers
    except Exception as error:
        save(root/'simulation.json', dict(status, status='BLOCKED', updated=now(),
             completed=len(answers), error='REQUEST_STATE_UNKNOWN' if str(error)=='REQUEST_STATE_UNKNOWN'
             else type(error).__name__))
        raise


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('ticker')
    parser.add_argument('--limit', type=int, default=0, help='Maximum additional Codex calls (default 0).')
    parser.add_argument('--recover', help='Explicitly retry one confirmed interrupted date once.')
    args = parser.parse_args()
    require(re.fullmatch('[0-9]{6}', args.ticker) and 0 <= args.limit <= 66)
    root = BASE/args.ticker
    days = schedule()
    with lock_folder(root,'replay.lock'):
        require(args.recover is None or args.recover in [d for d,_,_ in days[1:]])
        answers = dispatch(args.ticker, root, days, args.limit, args.recover)
        if len(answers) == len(days)-1:
            from tools.watch_replay_report import finalize
            finalize(args.ticker, root, days, answers)


if __name__ == '__main__':
    main()
