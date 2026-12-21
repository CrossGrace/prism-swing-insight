"""Optional statistics only, excluded from dbv1_cycle. Missing evidence cannot pass by default."""
import argparse
import hashlib
import json
from pathlib import Path


def grade(row):
    fields = ('sessions','required','recalled','claims','accurate','duplicates','numbers','matched',
              'missing_numbers','unsupported','future','other_symbol','schema_published')
    if not all(type(row.get(k)) is int and row[k]>=0 for k in fields):
        return 'BLOCKED'
    if any(row[a]>row[b] for a,b in [('recalled','required'),('accurate','claims'),
                                    ('duplicates','claims'),('matched','numbers')]):
        return 'FAIL'
    if row['future'] or row['other_symbol'] or row['numbers']!=row['matched']:
        return 'FAIL'
    if any(row[k]<n for k,n in [('sessions',10),('required',50),('claims',100),('numbers',30)]):
        return 'BLOCKED'
    passed = (100*row['recalled']>=95*row['required'] and
              100*row['accurate']>=99*row['claims'] and
              100*row['duplicates']<=5*row['claims'] and row['matched']==row['numbers'] and
              not any(row[k] for k in fields[-5:]))
    return 'PASS' if passed else 'FAIL'


if __name__=='__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('adjudication',type=Path)
    parser.add_argument('sha')
    args = parser.parse_args()
    raw = args.adjudication.read_bytes()
    if hashlib.sha256(raw).hexdigest()!=args.sha:
        raise SystemExit(2)
    data = json.loads(raw)
    results = {k:grade(data.get(k,{})) for k in ('historical','daily_detailed')}
    print(json.dumps(results))
    raise SystemExit(1 if 'FAIL' in results.values() else 2 if 'BLOCKED' in results.values() else 0)
