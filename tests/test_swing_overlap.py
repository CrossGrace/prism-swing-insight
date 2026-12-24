import json
import subprocess

import pytest

from tools import swing_minute_archive as a, watch_prices as w


def test_exact_ohlcv():
    def raw(value):
        return w.encode(dict.fromkeys(w.FIELDS, value))
    assert a.same_bar(raw('100.0'), raw('100'))
    assert not a.same_bar(raw('9007199254740992'), raw('9007199254740993'))
    assert not a.same_bar(raw('1.00000000000000000001'), raw('1.0'))
    for item in ['NaN','-1','0','Infinity','']:
        with pytest.raises((ValueError,w.Fault)):
            a.same_bar(raw(item),raw(item))


def test_archive_isolates_only_matching_symbol_day(tmp_path):
    dates = ['2025-12-19','2025-12-22','2026-12-22','2026-12-23','2026-12-24']
    at = w.instant('2026-12-24T19:20:00+09:00')
    cfg = w.calendar(dict(source='KRX.test', coverage={'from':'2024-02-01','to':'2026-12-31'},
                          sessions=[dict(date=d,open='09:00',close='15:30') for d in dates]), a.TICKERS)
    w.initialize(tmp_path/'source',cfg,'fixture')
    w.initialize(tmp_path/'market',dict(cfg,minute_research=1),'fixture')
    source, store = [w.Store(tmp_path/k,lambda:at) for k in ['source','market']]
    for code in a.TICKERS:
        for day in dates[-3:]:
            observed = w.instant(day+'T18:00:00+09:00')
            for db in (source,store):
                db.clock=lambda:observed
                v = 11 if db is source and code=='010060' and day!='2026-12-24' else 10
                w.append(db,code,'1m',[(day,['151900',v,v,v,v,1])],observed)
    report = a.audit(store,source,w.daily_due(store,at),at)
    assert a.audit_code(report,0)==10
    result = report['symbols']['010060']
    assert result['mismatches']==2 and result['overlap']['2026-12-22']['mismatches']==1
    assert result['overlap']['2026-12-23']['mismatches']==1
    w.save(tmp_path/'coverage.json',report)
    w.save(tmp_path/'audit-state.json',dict(as_of=report['as_of'],auditHash=report['auditHash']))
    subprocess.run(['node','--no-warnings','--input-type=module','-e',"""
        import { DatabaseSync } from 'node:sqlite';
        import { copyFileSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
        import { bars, ingest } from './research/swing/archive.mjs';
        import assert from 'node:assert/strict';
        const file=process.argv[1]+'/market/mi.sqlite3';
        const now=new Date('2026-12-24T19:21:00+09:00');
        const db=new DatabaseSync(file);
        const read=()=>bars(db,'010060','1m','2026-12-23','2026-12-24',now);
        assert.deepEqual([...read().keys()],['2026-12-24']);
        const data=ingest(file,'forward',now);
        assert.equal(data.sets['010060'].forward[0].bars.length,0);
        assert.equal(data.sets['005930'].forward[0].bars.length,1);
        assert.throws(()=>ingest(file,'forward',new Date('2026-12-25T19:21:00+09:00')));
        const path=process.argv[1]+'/coverage.json', original=readFileSync(path);
        const tampered=JSON.parse(original);
        tampered.symbols['010060'].overlap['2026-12-23'].mismatches=0;
        writeFileSync(path,JSON.stringify(tampered));
        assert.throws(read);
        assert(ingest(file,'development',now).sets['010060']);
        assert.throws(()=>ingest(file,'forward',now));
        writeFileSync(path,original);
        assert(ingest(file,'forward',new Date('2026-12-24T23:00:00+09:00')).sets['005930']);
        // The same study after the switch: only the database has moved to DB1, the audit files have not.
        const home=process.argv[1]+'/prism-agent-db1', moved=home+'/stores/minutes/mi.sqlite3';
        mkdirSync(home+'/stores/minutes',{recursive:true});
        copyFileSync(file,moved);
        writeFileSync(home+'/unified.json',JSON.stringify({version:1,stores:{market:'stores/minutes'}}));
        assert.deepEqual(ingest(file,'forward',now),data);
        renameSync(path,path+'.away');
        assert.throws(()=>ingest(file,'forward',now),/ENOENT/);
        renameSync(path+'.away',path);
        rmSync(home,{recursive:true});
        db.exec("UPDATE db1_bars SET ohlcv='{}' WHERE symbol='010060' AND start LIKE '2026-12-24%'");
        assert.throws(read,/AUDIT/);
    """,str(tmp_path)],check=True)
    result['overlap'].clear()
    assert a.audit_code(report,0)==1


def test_reviewed_only_differences_warn_without_stopping_studies(monkeypatch):
    from types import SimpleNamespace
    source, archive = object(), object()
    day = '2026-12-22'
    def samples(values):
        return [dict(end=w.instant(day+f'T09:0{i}:00+09:00'),ohlcv=w.encode(dict.fromkeys(w.FIELDS,v)))
                for i,v in enumerate(values,1)]
    monkeypatch.setattr(a,'forward_rows',lambda *_:[])
    monkeypatch.setattr(w,'prices',lambda *_:samples(['100.0','102','101']))
    row = a.comparison(archive,source,'010060',samples(['100','101','101']),None,[SimpleNamespace(date=day)])
    assert row['overlap'][day] == dict(compared=3,formatOnly=1,mismatches=1)
    row['days'] = {day:{}}
    report = dict(symbols={'010060':row})
    assert a.audit_code(report,0)==0
    assert a.audit_code(report,1)==10
    row['overlap']['2026-07-10'] = row['overlap'].pop(day)
    assert a.audit_code(report,0)==1
