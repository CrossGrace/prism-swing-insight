"""KIS archive refresh followed by isolated price-only studies. No promotion or orders."""
from datetime import datetime
import fcntl
import json
import os
from pathlib import Path
import subprocess
import sys
from zoneinfo import ZoneInfo

ROOT = Path.home()/'.local/state/prism-swing-research'
MODES = ('development','forward')


def publish(root, mode, at, raw):
    result = json.loads(raw)
    if (mode not in MODES or result.get('mode') != mode or result.get('holdout') != 'LOCKED'
            or result.get('decisionEligible') is not False or not result.get('digest')
            or result.get('status') not in ('CONTINUE_CAPTURE','INPUT_UNAVAILABLE')):
        raise ValueError('research boundary')
    result['tickerStatus'] = {
        code: 'CONTINUE_CAPTURE' if (
            row.get('results') or any(segment.get('results') for segment in row.get('segments', []))
        ) else 'INPUT_UNAVAILABLE'
        for code, row in result.get('symbols', {}).items()
    }
    latest = root/(mode+'.json')
    if latest.exists():
        previous = json.loads(latest.read_bytes())
        if previous.pop('archivedAt', '')[:10] == at.date().isoformat() and previous == result:
            return result['status']
    result['archivedAt'] = at.isoformat()
    folder = root/'history'/at.date().isoformat()
    folder.mkdir(mode=0o700, parents=True, exist_ok=True)
    path = folder/(at.strftime('%H%M%S%f')+'-'+mode+'.json')
    with path.open('x', encoding='utf-8') as stream:
        os.fchmod(stream.fileno(), 0o600)
        json.dump(result, stream, allow_nan=False, ensure_ascii=False)
        stream.flush()
        os.fsync(stream.fileno())
    # Publish an immutable snapshot via an atomic link replacement.
    tmp = root/(path.name+'.pending')
    os.link(path,tmp)
    os.replace(tmp,root/(mode+'.json'))
    return result['status']


def main():
    from tools import swing_health
    now = datetime.now(ZoneInfo('Asia/Seoul'))
    session = swing_health.calendar_info(now)[1]
    if not session:
        return 0
    if session['date'] != now.date().isoformat() or now.strftime('%H:%M') < session['close']:
        return 2
    os.umask(0o077)
    ROOT.mkdir(mode=0o700,parents=True,exist_ok=True)
    if ROOT.resolve()!=ROOT or ROOT.stat().st_uid!=os.getuid() or ROOT.stat().st_mode&0o077:
        return 2
    with (ROOT/'run.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        # Leave a margin for shutdown and publication before the KST date changes.
        cutoff = now.replace(hour=23, minute=59, second=30, microsecond=0)

        def remaining():
            return (cutoff-datetime.now(now.tzinfo)).total_seconds()

        if remaining() <= 0:
            return 2
        code = subprocess.run([sys.executable,'-B','-u','-m','tools.swing_minute_archive','collect'],
                              timeout=remaining()).returncode
        if code not in (0, 10):
            return 1
        # study.mjs already evaluates eligible tickers independently and gates pooled scores.
        # Preserve nonzero status for a degraded collection, even when some studies succeed.
        for mode in MODES:
            if mode == 'forward' and session['date'] < '2026-12-23':
                continue
            if remaining() <= 0:
                return 2
            data = subprocess.check_output(['node','--no-warnings','research/swing/study.mjs',mode],
                                           timeout=min(1200, remaining()))
            if remaining() <= 0:
                return 2
            status = publish(ROOT, mode, datetime.now(now.tzinfo), data)
            print(mode, status)
        return code


if __name__ == '__main__':
    sys.exit(main())
