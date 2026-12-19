"""Verify the immutable reference experiment before publishing a parallel research ledger."""
import argparse
import os
import subprocess

from mi_service.store import decode, digest, encode, require
from tools.pointb_blind import packet
from tools.pointb_patterns import minute, scan
from tools.watch_replay import NODE, OCI, REPO, prefix, state, summarize, verified
from tools.watch_replay_minutes import BASE, SPLIT, coverage, now, read, save, schedule


def replay(ticker, data, days, answers, signals, frozen=None):
    require(data['version'] == 1 and data['ticker'] == ticker and data['validationStart'] == SPLIT
            and not data.get('synthetic'))
    checks = coverage(data['sessions'], days)
    cal = [[d, minute(o), minute(c)-11] for d,o,c in days]
    body = dict(ticker=ticker, dataset=data, calendar=cal, answers=answers, signals=signals,
                frozen=frozen)
    job = subprocess.run([NODE, 'tools/watch_replay.mjs'], cwd=REPO, input=encode(body).encode(),
                         capture_output=True, timeout=60, check=True, env={'PATH':os.defpath})
    results = decode(job.stdout)
    return dict(results, ticker=ticker, coverage=checks, source=digest(data), answers=digest(answers),
                signals=digest(signals), mode='PRICE_ONLY_RESEARCH', decisionEligible=False)


def verify_source(src, data):
    history, answers, seen = [], {}, set()
    for day, rows in data['sessions']:
        if history:
            answers[day] = verified(src/'blind'/day, packet(history), seen)
        history.append(summarize(rows))
    return answers


def corrected_oci(days):
    src = OCI/'loops/input'
    data = read(src/'minutes.json')
    require(read(src/'blind/pin.json')['source'] == digest(data))
    answers = verify_source(src, data)
    ref = read(OCI/'loops/audit.json')
    frozen = dict(c=ref['c'], fixed=read(src/'result.json')['normal']['base'],
                  candidate=ref['audit']['final'], fills=ref['fills'])
    return replay('010060', data, days, answers, read(OCI/'signals.json'), frozen)


def finalize(ticker, root, days, answers):
    path = root/'simulation.json'
    try:
        data = read(root/'minutes.json')
        require(data['sessions'] == prefix(root, days, ticker))
        require(read(root/'minutes-index.json')['sha256'] == digest(data))
        require(len(answers) == len(days)-1 and verify_source(root, data) == answers)
        signals = scan(data, expected_ticker=ticker)
        result = replay(ticker, data, days, answers, signals)
        oci = corrected_oci(days)
        save(root/'signals.json', signals)
        save(root/'audit.json', dict(ticker=ticker, source=digest(data), audit=result.pop('audit')))
        oci.pop('audit')
        final = state(ticker, days, len(answers), data['sessions'])
        final.update(result, coverageStatus='PARTIAL' if result['coverage']['missingMinutes']
                     or result['missingHours'] else 'COMPLETE', retrospective=True, status='COMPLETE', oci=oci, updated=now())
        save(path, final)
        print('COMPLETE', ticker, len(answers), flush=True)
    except Exception as exc:
        save(path, dict(read(path), status='BLOCKED', updated=now(), error=type(exc).__name__))
        raise


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--oci', action='store_true', required=True)
    parser.parse_args()
    os.umask(0o077)
    result = corrected_oci(schedule())
    save(BASE/'010060'/'corrected.json', result)
    print(encode(result['normal']['candidate'] | dict(trades=None)))
