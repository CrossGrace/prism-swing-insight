"""External checks for the isolated DB-08 and DB-09 handoff. No agent execution."""
from datetime import datetime, timezone
import hashlib
import json
from pathlib import Path
import re
from urllib.parse import parse_qs, urlsplit

INPUT = Path(__file__).with_name('dbv1_dryrun.json')
HEX = re.compile('[a-f0-9]{64}')


def sha(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def check_requests(records):
    spec = json.loads(INPUT.read_text())
    errors = []
    routes = ['intelligence/read']*2+['market/read']*2+['pattern/search','intelligence/read']
    formats = ['json','markdown','json','png','json','json']
    if len(records)!=6:
        return [f'GET count expected 6 observed {len(records)}']
    headers = [row['headers'] for row in records]
    for i,(row,h,route,fmt) in enumerate(zip(records,headers,routes,formats)):
        status = 400 if i==5 else 200
        url = urlsplit(row['request'])
        at = spec['as_of'][:19] if i==5 else spec['as_of']
        params = dict(symbol=[spec['symbol']],as_of=[at],format=[fmt])
        if i in (2,3,4):
            params['interval'] = ['1d']
        if i in (2,3):
            params['bars'] = ['20']
        mime = dict(json='application/json',markdown='text/markdown',png='image/png')[fmt]
        if (url.path!='/api/'+route or parse_qs(url.query,keep_blank_values=True)!=params or
                url.scheme or url.netloc or url.fragment):
            errors.append(f'GET {i} expected {route} {params}, request mismatch')
        if row['code']!=status or h['Content-Type'].split(';')[0]!=mime:
            errors.append(f'GET {i} expected {status} {mime}, observed {row["code"]} {h["Content-Type"]}')
        if not HEX.fullmatch(row['sha256']) or row['length']<=0 or not h['X-Request-ID']:
            errors.append(f'GET {i} missing response evidence')
        if i<5 and (h['X-Data-Lane']!='fixture' or h['X-Data-Origin']!='live'
                    or h['X-Data-Symbol']!=spec['symbol'] or h['X-Data-As-Of']!=at
                    or not HEX.fullmatch(h['X-Data-Version'] or '')):
            errors.append(f'GET {i} unexpected lane, origin, symbol, cutoff or version')
    for i in (0,2):
        if headers[i]['X-Data-Version']!=headers[i+1]['X-Data-Version']:
            errors.append(f'GET {i} and {i+1} different versions')
    ids = [headers[i]['X-Data-Inputs'] for i in (2,3,4)]
    if not HEX.fullmatch(ids[0] or '') or len(set(ids))!=1:
        errors.append('market, PNG and pattern must share the same 20 inputs')
    return errors


def writer_errors(rows):
    expected = ['SUCCEEDED','SUCCEEDED','PARTIAL','SUCCEEDED']
    states = [r['status'] for r in rows]
    if states!=expected:
        return [f'run states expected {expected} observed {states}']
    clean, repeat, partial, recovered = rows
    errors = []
    for field in ('raw','summaries','business_sha','run_id'):
        values = [row[field] for row in (clean,repeat,recovered)]
        if len(set(values))!=1:
            errors.append(f'{field} expected identical, observed {values}')
    if (clean['raw'],clean['summaries'])!=(122,2) or partial['summaries']!=0:
        errors.append(f"expected 122 raw, 2 summaries and 0 partial summaries, observed "
                      f"{clean['raw']}, {clean['summaries']}, {partial['summaries']}")
    if partial['run_id']!=recovered['run_id']:
        errors.append('recovery must resume the partial run')
    if not HEX.fullmatch(clean['business_sha']) or not HEX.fullmatch(clean['run_id']):
        errors.append('invalid business or run digest')
    expected_calls = [['company','fred','kis'],[],['company','fred','fred','kis'],['fred']]
    if [row['sources_called'] for row in rows]!=expected_calls:
        errors.append('unexpected source dispatch or duplicate retry')
    return errors


def utc(value):
    stamp = datetime.fromisoformat(value)
    if stamp.utcoffset() is None:
        raise ValueError('timezone required')
    return stamp.astimezone(timezone.utc)


def assess(folder, build, fixture):
    """Require externally recorded session identities, ordered runs and bound JSONL logs."""
    checkpoint, writer, results = None, None, {}
    for key,role in [('DB-08','DB Agent'),('DB-09','Decision Agent')]:
        path = folder/(key+'.json')
        log = folder/(key+'.jsonl')
        result = results[key] = dict(status='UNVERIFIED',expected=role+' independent fixture session',
                                     evidence=[str(path),str(log)],observed='missing record')
        try:
            data = json.loads(path.read_text())
            if data['execution']!='independent' or not data['session']:
                result['observed'] = 'independent session missing'
                continue
            if data['build']!=build or data['fixture']!=fixture:
                result['observed'] = 'different candidate or fixture'
                continue
            if role!=data['actor'] or data['log_sha']!=sha(log):
                result.update(status='FAIL',observed='actor or log digest mismatch')
                continue
            rows = [json.loads(line) for line in log.read_text().splitlines()]
            errors = []
            if not HEX.fullmatch(data['checkpoint']) or utc(data['started'])>utc(data['finished']):
                errors.append('invalid checkpoint or timestamps')
            counters = ['external_calls','production_writes','orders','policy','decision_model']
            if key=='DB-09':
                counters += ['direct_sql','collection','business_writes']
            for name in counters:
                value = data['audit'][name]
                if type(value) is not int or value!=0:
                    errors.append(f'{name} expected 0 observed {value}')
            if key=='DB-08':
                errors += writer_errors(rows)
                if not errors:
                    checkpoint, writer = data['checkpoint'],data
            else:
                errors += check_requests(rows)
                if not errors and not writer:
                    result['observed'] = 'no verified writer session'
                    continue
                if writer and (data['session']==writer['session'] or utc(data['started'])<utc(writer['finished'])
                               or checkpoint!=data['checkpoint'] or checkpoint!=data['checkpoint_after']):
                    errors.append('session, order or checkpoint mismatch')
            result.update(status='FAIL' if errors else 'PASS',observed=errors or
                          dict(session=data['session'],log_sha=data['log_sha'],records=len(rows)))
        except (OSError,ValueError,KeyError,TypeError,AttributeError) as exc:
            result['observed'] = f'missing or malformed evidence ({type(exc).__name__})'
    return checkpoint,results
