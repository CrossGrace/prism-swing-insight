"""Generate the private, immutable KRX query list from an operator-approved calendar."""
import argparse
import hashlib
import json
import random
from pathlib import Path

SEED = 20261218


def generate(calendar):
    sessions = {s['date']:s for s in calendar['sessions']}
    days = sorted(d for d in sessions if '2026-09-11'<=d<='2026-12-15')
    if len(days)!=64 or days[0]!='2026-09-11' or days[-1]!='2026-12-15':
        raise ValueError('KRX dates need review')
    rng = random.Random(SEED)
    records = []
    for i in range(20):
        d = rng.choice(days[len(days)*i//20:len(days)*(i+1)//20])
        hh,mm = map(int,sessions[d]['open'].split(':'))
        offset = rng.randrange(*[(-40,-10),(0,90),(90,300),(300,390),(390,450)][i%5])
        h,m = divmod(hh*60+mm+offset,60)
        records.append(f'{d}T{h:02}:{m:02}:00+09:00')
    for d in ['2026-12-16','2026-12-17']:
        if d not in sessions:
            raise ValueError('extension not verified')
        records.append(d+'T08:30:00+09:00')
    return dict(seed=SEED,symbol='010060',sessions=days+['2026-12-16','2026-12-17'],
                calendar=calendar['revision'],as_of=records)


if __name__=='__main__':
    p = argparse.ArgumentParser()
    p.add_argument('calendar',type=Path)
    p.add_argument('out',type=Path)
    args = p.parse_args()
    body = json.dumps(generate(json.loads(args.calendar.read_bytes())),sort_keys=True).encode()
    with args.out.open('xb') as f:
        f.write(body)
    print(hashlib.sha256(body).hexdigest())
