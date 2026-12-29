from datetime import datetime
from pathlib import Path
from shutil import which
from types import SimpleNamespace

import pytest

from tools import selected_paper as p, watchlist, decision_model
from mi_service.kis_collector import Session


def at(day='2026-12-21',time='08:52'):
    return datetime.fromisoformat(day+'T'+time+':00+09:00')


def answer():
    return dict(risk='LOW',action='ALLOW',entryFactor=1,spacingFactor=1,
                weights=[35,25,10,10,10,10,0],targetFactors=[1,1,1],rationale='example',
                warning='risk',evidence_ids=['PRICE'],links=[])


def prices(home,ticker,time):
    p.save(home/ticker/'prices.json',dict(symbol=ticker,status='PARTIAL',decisionEligible=False,
           as_of=p.instant(time.isoformat()),lastAttempt={'status':'OK'},
           daily={'through':'2026-12-18','closeVerified':True}))


@pytest.fixture
def store(tmp_path,monkeypatch):
    monkeypatch.setattr(p,'NODE',Path(which('node')))
    monkeypatch.setattr(p,'STATE',tmp_path/'oci')
    p.save(tmp_path/'symbols.json',{t:t for t in p.SYMBOLS})
    for ticker in p.SYMBOLS:
        prices(tmp_path,ticker,at(time='07:35'))
        p.choose(tmp_path,ticker,'r4',0)
    sessions=[Session(day,i,'09:00','15:30') for i,day in enumerate(
        ['2026-12-18','2026-12-21','2026-12-22','2026-12-23'])]
    monkeypatch.setattr(p,'history',lambda *args:{s.date:[['151900',200000,200000,200000,200000,1]]
                        for s in args[2][:-1]})
    return SimpleNamespace(config={'watch_prices':1,'symbols':p.SYMBOLS,
        'coverage':{'from':'2026-12-18','to':'2026-12-26'}},cal=SimpleNamespace(sessions=sessions))


def ready(day):
    p.save(p.STATE/'status'/day/'decision.json',dict(date=day,status='PAPER_READY'))
    p.save(p.STATE/'sessions'/day/'plan.json',dict(mode='PAPER_ONLY',decisionEligible=False,date=day,
           priorClose=200000,ids=['PRICE','FRED'],answer=answer(),completed=day+'T08:45:00+09:00'))


def test_only_selected_changes_and_manual_update_does_not_select(tmp_path,store):
    ready(p.FIRST)
    ticker=p.OCI
    dest=p.folder(tmp_path,ticker)
    def update(policy=None):
        assert p.update(tmp_path,ticker,at(),policy,store)['status']=='PREOPEN'
    update()
    r4=(dest/'r4.json').read_bytes()
    assert not (dest/'r3.json').exists()
    for policy in p.POLICIES[1:]:
        update(policy)
        assert p.read(dest/(policy+'.json'))['automatic'] is False
    assert (dest/'r4.json').read_bytes()==r4 and p.selection(tmp_path,ticker)['policy']=='r4'
    assert watchlist.selected_report(tmp_path,ticker,p.FIRST,at())=='PREOPEN'
    p.choose(tmp_path,ticker,'r3',1)
    assert not watchlist.selected_report(tmp_path,ticker,p.FIRST,at())
    with pytest.raises(ValueError):
        p.choose(tmp_path,ticker,'base',1)
    update()
    assert (dest/'r4.json').read_bytes()==r4 and p.read(dest/'r3.json')['automatic']
    assert all(p.selection(tmp_path,t)['policy']=='r4' for t in p.SYMBOLS[1:])
    with pytest.raises(ValueError):
        p.update(tmp_path,ticker,at(),'../live',store)
    with pytest.raises(BlockingIOError),p.locked(tmp_path,ticker):
        update()


def test_missing_prefix_is_not_a_trade_and_no_reset_after_inception(tmp_path,store,monkeypatch):
    dest=p.folder(tmp_path,p.OCI)
    assert p.update(tmp_path,p.OCI,at(),store=store)['reason']=='NO_PLAN'
    assert not (dest/'r4.json').exists()
    day='2026-12-22'
    ready(day)
    when=at(day,'15:46')
    prices(tmp_path,p.OCI,when)
    def tape(store,ticker,sessions,cutoff):
        hist={s.date:[['151900',200000,200000,200000,200000,1]] for s in sessions[:-1]}
        if sessions[-1].date==day:
            hist[day]=[[t,185000,185000,179000 if i==0 else 185000,185000,10]
                       for i,t in enumerate(p.labels(sessions[-1],cutoff))]
        return hist
    monkeypatch.setattr(p,'history',tape)
    monkeypatch.setattr(p,'assess',lambda previous,d,bars,slot:dict(at=slot,status='MISSING'))
    assert p.update(tmp_path,p.OCI,when,store=store)['status']=='MARKED'
    first=p.read(dest/'r4.json')
    assert first['shares']==5 and first['missingBeforeStart']==[p.FIRST] and first['missingHours']==6
    assert first['days'][0]['date']==day and first['days'][0]['lastMinute']==919
    assert first['days'][0]['decisionModel'] is None
    assert first['days'][0]['net']==first['net'] and first['days'][0]['equity']==first['equity']
    # The legacy marked account predates persisted daily projections.
    p.save(dest/'r4.json',{k:v for k,v in first.items() if k!='days'})
    assert p.update(tmp_path,p.OCI,when,store=store)['status']=='MARKED'
    assert p.read(dest/'r4.json')==first
    next_day='2026-12-23'
    prices(tmp_path,p.OCI,at(next_day,'07:35'))
    assert p.update(tmp_path,p.OCI,at(next_day),store=store)['status']=='MISSING'
    assert p.read(dest/'r4.json')==first
    ready(next_day)
    assert p.update(tmp_path,p.OCI,at(next_day),store=store)['status']=='PREOPEN'
    assert p.read(dest/'r4.json')['shares']==5
    days=p.read(dest/'r4.json')['days']
    assert days[:1]==first['days'] and days[-1]['status']=='PREOPEN' and days[-1]['close'] is None
    ready(p.FIRST)
    assert p.update(tmp_path,p.OCI,at(next_day),store=store)['status']=='MISSING'
    assert p.read(dest/'r4.json')['startedOn']==day


@pytest.mark.parametrize('ticker',p.SYMBOLS[1:])
def test_one_price_only_turn_per_day_and_none_on_manual_refresh(tmp_path,store,monkeypatch,ticker):
    calls=[]
    when=at(time='08:12')
    if ticker=='005850':
        decision_model.change(tmp_path,dict(model='gpt-6-luna',effort='max',revision=0),ticker)
    expected=('gpt-6-luna','max') if ticker=='005850' else ('gpt-6.3-astra','low')
    monkeypatch.setattr(p,'prior_input',lambda *a:({'PRICE':[[100,100,100,100,1]]},200000))
    def infer(dest,evidence,**kw):
        assert not kw['web'] and set(evidence)=={'PRICE'}
        assert (kw['model'],kw['effort'])==expected
        calls.append(dest)
        dest.mkdir(parents=True,exist_ok=False)
        prompt=p.POLICY+'\nexample\n'+p.encode(evidence)
        p.save(dest/'request.json',dict(prompt=prompt,input_sha256=p.sha(prompt),model=kw['model'],effort=kw['effort']))
        p.save(dest/'answer.json',dict(answer=answer(),input_sha256=p.sha(prompt),model=kw['model'],effort=kw['effort'],
            start=when.isoformat(),end=when.isoformat(),web=False,web_searches=0))
        return answer()
    def call(time):
        return p.prepare(tmp_path,ticker,time,store,clock=lambda:time,infer=infer)
    assert call(when)=='PAPER_READY'
    original=p.read(calls[0]/'plan.json')['decisionModel']
    assert (original['model'],original['effort'])==expected
    decision_model.change(tmp_path,dict(model='gpt-6.3-astra',effort='high',revision=original['revision']),ticker)
    assert call(when)=='ALREADY_SAVED'
    assert p.read(calls[0]/'plan.json')['decisionModel']==original
    assert p.update(tmp_path,ticker,at(),store=store)['status']=='PREOPEN'
    assert p.update(tmp_path,ticker,at(),'r3',store)['status']=='PREOPEN'
    assert call(at('2026-12-26'))=='CLOSED'
    with pytest.raises(ValueError):
        call(at(time='08:50'))
    assert len(calls)==1
    path=p.folder(tmp_path,ticker)/'r4.json'
    saved=p.read(path)
    assert saved['days'][0]['decisionModel']==original
    req=p.read(calls[0]/'request.json')
    p.save(calls[0]/'request.json',dict(req,prompt='changed'))
    assert p.update(tmp_path,ticker,at(),store=store)['status']=='MISSING'
    assert p.read(path)==saved


def test_invalid_decision_preference_blocks_dispatch(tmp_path,store,monkeypatch):
    ticker=p.SYMBOLS[1]
    monkeypatch.setattr(p,'prior_input',lambda *a:({'PRICE':[]},200000))
    profile=dict(model='gpt-6.3-astra',effort='low',revision=1)
    for invalid in [dict(profile,model='unknown'),dict(profile,effort='invalid'),
                    dict(profile,revision=0),dict(profile,extra='field')]:
        p.save(tmp_path/decision_model.FILE,invalid)
        with pytest.raises(ValueError):
            p.prepare(tmp_path,ticker,at(time='08:12'),store,clock=lambda:at(time='08:12'),
                      infer=lambda *a,**kw:pytest.fail('unexpected dispatch'))


def test_partial_turn_is_not_retried_or_backdated(tmp_path,store):
    t=p.SYMBOLS[1]
    (p.folder(tmp_path,t)/'morning'/p.FIRST).mkdir(parents=True)
    assert p.prepare(tmp_path,t,at(time='08:12'),store,infer=lambda *a:pytest.fail())=='INCOMPLETE'
    assert p.update(tmp_path,t,at(),store=store)['status']=='MISSING'
    assert p.validate_span([['090000'],['090200']],['090000','090100','090200'])==1
    with pytest.raises(ValueError):
        p.validate_span([['090000']],['090000','090100'])


def test_s1_starts_on_samsung_with_new_capital_and_no_backfill(tmp_path,store,monkeypatch):
    ticker='005930'
    for other in ('010060','005850'):
        with pytest.raises(ValueError):
            p.choose(tmp_path,other,'s1',1)
        with pytest.raises(ValueError):
            p.update(tmp_path,other,at(),'s1',store)
        assert p.selection(tmp_path,other)['policy']=='r4'
    dest=p.folder(tmp_path,ticker)
    p.choose(tmp_path,ticker,'s1',1)
    assert p.update(tmp_path,ticker,at(),store=store)['reason']=='NO_PLAN'
    assert not (dest/'s1.json').exists()
    day=p.S1_FIRST
    prices(tmp_path,ticker,at(day,'07:35'))
    base=dest/'morning'/day
    reply=dict(answer=answer())
    p.save(base/'answer.json',reply)
    p.save(base/'plan.json',dict(mode='PAPER_ONLY',decisionEligible=False,ticker=ticker,date=day,
           ids=['PRICE'],priorClose=200000,answer=reply['answer'],source=p.digest(reply),completed=day+'T08:15:00+09:00'))
    assert p.update(tmp_path,ticker,at(day),store=store)['status']=='PREOPEN'
    initial=p.read(dest/'s1.json')
    assert initial['startedOn']==day and initial['missingBeforeStart']==[]
    assert initial['cash']==10000000 and not initial['shares'] and not initial['fills']
    assert watchlist.selected_report(tmp_path,ticker,day,at(day,'08:55'))=='PREOPEN'
    when=at(day,'09:01')
    prices(tmp_path,ticker,when)
    monkeypatch.setattr(p,'history',lambda *a:{p.FIRST:[['151900',200000,200000,200000,200000,5]],
                                             day:[['090000',190000,190000,185000,187000,10]]})
    for _ in range(2):
        assert p.update(tmp_path,ticker,when,store=store)['status']=='INTRADAY'
        x=p.read(dest/'s1.json')
        assert x['shares']==5 and len(x['fills'])==1 and x['fills'][0]['price']==186000
    assert not (dest/'r4.json').exists()


def test_hourly_append_preserves_frozen_grades_and_rejects_real_signal_changes(tmp_path, store, monkeypatch):
    day, ticker = p.FIRST, p.OCI
    ready(day)

    def tape(store, ticker, sessions, cutoff):
        return {s.date: [[t, 200000, 200000, 200000, 200000, 10] for t in p.labels(s, cutoff)]
                for s in sessions}

    def refresh(time):
        when = at(day, time)
        prices(tmp_path, ticker, when)
        return p.update(tmp_path, ticker, when, store=store)['status']

    monkeypatch.setattr(p, 'history', tape)
    assert refresh('10:04') == 'INTRADAY'
    dest = p.folder(tmp_path, ticker)
    path = dest/'inputs'/(day+'.json')
    first = p.read(path)['row']['signals']
    assert first[0]['methods']['pattern'] == [5, 'BASE']
    assert refresh('11:04') == 'INTRADAY'
    signals = p.read(path)['row']['signals']
    assert len(signals) == 2 and signals[:1] == first
    saved = path.read_bytes(), (dest/'r4.json').read_bytes()
    assess = p.assess

    def revised(*args):
        signal = assess(*args)
        if signal['at'] == 600:
            signal['methods']['pattern'] = (7, 'EDGE')
        return signal

    monkeypatch.setattr(p, 'assess', revised)
    assert refresh('12:04') == 'MISSING'
    assert saved == (path.read_bytes(), (dest/'r4.json').read_bytes())


def test_a_minute_that_alternates_keeps_its_first_saved_value_and_a_wide_change_still_stops(tmp_path,store,monkeypatch):
    """On 2026-12-24 KIS returned 187,800 and 187,900 in turn as the open of one settled minute."""
    day,ticker=p.FIRST,p.OCI
    ready(day)
    changed={}

    def tape(store,ticker,sessions,cutoff):
        return {s.date:[[t,changed.get(t,200000) if s.date==day else 200000,201000,199000,200000,10]
                        for t in p.labels(s,cutoff)] for s in sessions}

    def refresh(time):
        when=at(day,time)
        prices(tmp_path,ticker,when)
        return p.update(tmp_path,ticker,when,store=store)['status']

    monkeypatch.setattr(p,'history',tape)
    path=p.folder(tmp_path,ticker)/'inputs'/(day+'.json')
    assert refresh('10:04')=='INTRADAY' and 'revised' not in p.read(path)
    changed['091500']=199900
    assert refresh('11:04')=='INTRADAY'
    item=p.read(path)
    assert item['revised']==[555] and item['row']['bars'][15]['open']==200000 and len(item['row']['bars'])==124
    # The first value comes back, and the record that it had changed stays.
    changed.clear()
    assert refresh('12:04')=='INTRADAY' and p.read(path)['revised']==[555]
    # More than three different minutes is not one alternating bar.
    saved=path.read_bytes()
    changed.update({t:199900 for t in ('091500','091600','091700','091800')})
    assert refresh('13:04')=='MISSING' and path.read_bytes()==saved
    del changed['091800']
    assert refresh('15:46')=='MARKED'
    item=p.read(path)
    assert item['closed'] and item['revised']==[555,556,557] and {b['open'] for b in item['row']['bars']}=={200000}


@pytest.fixture
def hourly(tmp_path,store,monkeypatch):
    """Drive the real collector record and the paper update from the bars KIS has published so far."""
    from tools import watch_prices as w
    day,ticker=p.FIRST,p.OCI
    ready(day)
    saved={}

    def tape(store,ticker,sessions,cutoff):
        return {s.date:[[t,200000,206000,199000,200000+int(t[2:4])*100*(s.date==day),10]
                        for t in p.labels(s,cutoff) if s.date!=day or t in saved[ticker]] for s in sessions}

    def collect(when,late):
        """One completed collection. Like KIS, it returns every published bar of the interval."""
        def fetch(symbol,date,opening,closing):
            return [SimpleNamespace(time=t,open=1,high=1,low=1,close=1,volume=1)
                    for t in p.labels(session,p.instant(when.isoformat())) if t not in late]
        session=next(s for s in store.cal.sessions if s.date==day)
        path=tmp_path/ticker/'minute-attempts.json'
        attempts=p.read(path) if path.exists() else {}
        monkeypatch.setattr(w,'inventory',lambda *a:{day:set(saved[ticker])} if ticker in saved else {})
        monkeypatch.setattr(w,'token',lambda *a:None)
        monkeypatch.setattr(w,'append',lambda store,ticker,interval,rows,seen:
                            saved.setdefault(ticker,set()).update(r[0] for _,r in rows))
        w.sync_minutes(store,SimpleNamespace(fetch_session_minute_bars=fetch),ticker,[session],
                       p.instant(when.isoformat()),attempts)
        p.save(path,attempts)

    def refresh(time,late=(),fetched=True,error=False):
        when=at(day,time)
        if fetched:
            collect(when,late)
        prices(tmp_path,ticker,when)
        if error:
            path=tmp_path/ticker/'prices.json'
            p.save(path,dict(p.read(path),lastAttempt={'status':'ERROR'}))
        return p.update(tmp_path,ticker,when,store=store)['status']

    monkeypatch.setattr(p,'history',tape)
    dest=p.folder(tmp_path,ticker)
    return SimpleNamespace(refresh=refresh,home=tmp_path,ticker=ticker,saved=saved,
                           book=lambda:p.read(dest/'r4.json'),book_path=dest/'r4.json',
                           row=lambda:p.read(dest/'inputs'/(day+'.json'))['row'],
                           row_path=dest/'inputs'/(day+'.json'))


def test_late_newest_minute_keeps_the_update_and_appends_on_the_next_one(hourly):
    h=hourly
    assert h.refresh('09:04',late=['090300'])=='INTRADAY'
    book=h.book()
    assert book['lastMinute']==542 and book['gaps']==1 and book['days'][-1]['close']==200200
    assert [b['minute'] for b in h.row()['bars']]==[540,541,542]
    # The late bar arrives with the next collection. Two newer minutes are absent this time.
    assert h.refresh('10:04',late=['100200','100300'])=='INTRADAY'
    first=h.row()
    assert first['bars'][3]['minute']==543 and h.book()['lastMinute']==601 and h.book()['gaps']==2
    assert [s['at'] for s in first['signals']]==[600] and first['signals'][0]['status']=='OK'
    assert h.refresh('11:04')=='INTRADAY'
    second=h.row()
    assert second['bars'][:len(first['bars'])]==first['bars'] and second['signals'][:1]==first['signals']
    assert len(second['bars'])==124 and h.book()['gaps']==0 and h.book()['lastMinute']==663
    assert h.refresh('15:46')=='MARKED' and h.book()['lastMinute']==919


def test_hour_is_graded_only_after_its_deciding_minute_is_settled(hourly):
    h=hourly
    assert h.refresh('10:00',late=['095900'])=='INTRADAY'
    assert h.row()['signals']==[] and h.book()['missingHours']==0
    # Freezing MISSING here would reject every later update of the day.
    assert h.refresh('10:04')=='INTRADAY'
    assert [(s['at'],s['status']) for s in h.row()['signals']]==[(600,'OK')]
    # A minute that stays empty after newer bars is graded MISSING, never filled.
    assert h.refresh('11:04',late=['105900'])=='INTRADAY'
    assert [(s['at'],s['status']) for s in h.row()['signals']]==[(600,'OK'),(660,'MISSING')]
    assert h.book()['missingHours']==1 and h.book()['gaps']==1


@pytest.mark.parametrize('case',['too_long','not_fetched','fetch_error','no_record','other_minutes','opening'])
def test_real_collection_gap_is_still_missing(hourly,case):
    h=hourly
    day=p.FIRST
    record=h.home/h.ticker/'minute-attempts.json'
    assert h.refresh('10:04')=='INTRADAY'
    saved=h.book_path.read_bytes(),h.row_path.read_bytes()
    if case=='too_long':
        assert h.refresh('11:04',late=['110000','110100','110200','110300'])=='MISSING'
    elif case=='not_fetched':
        # Two closed minutes nobody asked for are not quiet minutes.
        assert h.refresh('10:06',fetched=False)=='MISSING'
    elif case=='fetch_error':
        assert h.refresh('11:04',late=['110300'],error=True)=='MISSING'
    elif case=='opening':
        h.saved[h.ticker].discard('090000')
        assert h.refresh('11:04',late=['090000'])=='MISSING'
    else:
        h.saved[h.ticker].update(t for t in p.labels(Session(day,0,'09:00','15:30'),
                                 p.instant(day+'T11:03:00+09:00')))
        if case=='other_minutes':
            p.save(record,{day:[day,'110300',p.digest(['110200','110300'])]})
        assert h.refresh('11:04',fetched=False)=='MISSING'
        # The same bars pass once the record names exactly the absent minute.
        p.save(record,{day:[day,'110300',p.digest(['110300'])]})
        assert h.refresh('11:04',fetched=False)=='INTRADAY'
        return
    assert saved==(h.book_path.read_bytes(),h.row_path.read_bytes())


def test_finished_session_without_its_final_minute_stays_missing(hourly):
    h=hourly
    assert h.refresh('15:04',late=['150300'])=='INTRADAY'
    saved=h.book_path.read_bytes(),h.row_path.read_bytes()
    assert h.refresh('15:46',late=['151900'])=='MISSING'
    assert saved==(h.book_path.read_bytes(),h.row_path.read_bytes())
    # The collector does not ask again for the same hole on the same day unless --repair clears its record.
    assert h.refresh('16:46')=='MISSING'
    (h.home/h.ticker/'minute-attempts.json').unlink()
    assert h.refresh('16:46')=='MARKED'


def test_complete_minutes_ignore_the_collection_record(hourly):
    h=hourly
    assert h.refresh('10:04')=='INTRADAY'
    record=h.home/h.ticker/'minute-attempts.json'
    assert p.read(record)=={}
    saved=h.book_path.read_bytes(),h.row_path.read_bytes()
    p.save(record,{p.FIRST:[p.FIRST,'090300','unrelated']})
    assert h.refresh('10:04',fetched=False)=='INTRADAY'
    record.unlink()
    assert h.refresh('10:04',fetched=False)=='INTRADAY'
    assert saved==(h.book_path.read_bytes(),h.row_path.read_bytes())


def test_per_symbol_settings_inherit_until_pinned_and_reject_stale_or_unsafe_paths(tmp_path):
    pick = decision_model.selection
    save = decision_model.change
    original = pick(tmp_path)
    common = save(tmp_path, dict(original,effort='high'))
    assert all(pick(tmp_path,ticker) == common for ticker in p.SYMBOLS)
    luna = save(tmp_path, dict(common,model='gpt-6-luna',effort='max'), p.OCI)
    astra = save(tmp_path, dict(common,effort='low'), p.SAMSUNG)
    assert pick(tmp_path,p.OCI) == luna and pick(tmp_path,p.SAMSUNG) == astra
    assert pick(tmp_path) == pick(tmp_path,'005850') == common
    with pytest.raises(ValueError):
        save(tmp_path,common,p.SAMSUNG)
    for ticker in ('../005930','000000',5930):
        with pytest.raises(ValueError):
            save(tmp_path,common,ticker)
    (tmp_path/'decision-model-005850.json').symlink_to(tmp_path/decision_model.FILE)
    with pytest.raises(ValueError):
        save(tmp_path,common,'005850')
    (tmp_path/decision_model.FILE).write_text('{}')
    assert pick(tmp_path,p.OCI) == luna and pick(tmp_path,p.SAMSUNG) == astra
    (tmp_path/'decision-model-005930.json').write_text('{}')
    with pytest.raises(ValueError):
        pick(tmp_path,p.SAMSUNG)


@pytest.mark.parametrize('overnight',[False,True])
def test_link_replays_full_book_and_survives_restarts_and_missing_turns(tmp_path,store,monkeypatch,overnight):
    ticker=p.OCI
    dest=p.folder(tmp_path,ticker)
    day='2026-12-22'
    close=at(day,'16:46')
    ready(day)
    prices(tmp_path,ticker,close)

    def tape(store,ticker,sessions,cutoff):
        return {s.date:[[t,200000,200000,200000,200000,10] for t in p.labels(s,cutoff)]
                for s in sessions}
    monkeypatch.setattr(p,'history',tape)
    monkeypatch.setattr(p,'assess',lambda *a:dict(at=a[-1],status='MISSING'))
    assert p.update(tmp_path,ticker,close,store=store)['status']=='MARKED'
    original=p.read(dest/'r4.json')
    scheduled=(dest/'scheduled.json').read_bytes()
    row=dict(date='2026-12-18',priorCompleteClose=200000,sessionStartMinute=540,continuousLast=919,
             bars=[dict(minute=m,open=v,high=v,low=v,close=v,volume=20) for m,v in [(540,179000),(919,200000)]],
             signals=[],ids=['PRICE'],answer=answer(),gaps=378)
    def seed(home,ticker,policy,when,old):
        return dict(ticker=ticker,policy=policy,rows=[row],beforeLink=old,linkedAt=when.isoformat(),
                    decisionModel=dict(model='gpt-6-luna',effort='max',revision=0))
    monkeypatch.setattr(p,'capture_origin',seed)
    archived=dest/'inputs'/(day+'.json')
    archived.rename(dest/'held-input.json')
    with pytest.raises(ValueError,match='MISSING_INPUT'):
        p.link(tmp_path,ticker,close,store)
    assert not archived.exists() and p.read(dest/'r4.json')==original
    (dest/'held-input.json').rename(archived)
    bad=dict(original,sources=['wrong'])
    p.save(dest/'r4.json',bad)
    with pytest.raises(ValueError):
        p.link(tmp_path,ticker,close,store)
    assert p.read(dest/'r4.json')==bad and not (dest/'r4-origin.json').exists()
    p.save(dest/'r4.json',original)
    when=at('2026-12-23','02:30') if overnight else close
    if overnight:
        with pytest.raises(ValueError):
            p.link(tmp_path,ticker,at('2026-12-23','09:00'),store)
        assert p.read(dest/'r4.json')==original
    assert p.link(tmp_path,ticker,when,store)['days']==3
    assert p.link(tmp_path,ticker,when,store)['status']=='ALREADY_LINKED'
    assert (dest/'scheduled.json').read_bytes()==scheduled
    first=p.read(dest/'r4.json')
    assert first['updated']==first['linkedAt']==when.isoformat()
    assert first['date']==day and first['asOf']==original['asOf']
    assert not (dest/'inputs'/'2026-12-23.json').exists()
    assert first['automatic'] is False and first['historyThrough']=='2026-12-18'
    assert first['missingDecisions']==[p.FIRST] and first['days'][1]['decisionStatus']=='MISSING'
    assert first['days'][0]['decisionModel']['model']=='gpt-6-luna'
    assert first['days'][1]['decisionModel'] is None
    assert first['fills'] and first['days'][-1]['count']==len(first['fills'])
    assert first['equity']!=original['equity']
    assert p.read(dest/'r4-origin.json')['beforeLink']==original
    monkeypatch.setattr(p,'capture_origin',lambda *args:pytest.fail('must reuse frozen history'))
    # A plan arriving after the historical gap cannot introduce retroactive buys.
    ready(p.FIRST)
    if overnight:
        assert p.update(tmp_path,ticker,when,store=store)['status']=='MISSING'
        assert p.read(dest/'r4.json')==first
    else:
        assert p.update(tmp_path,ticker,close,store=store)['status']=='MARKED'
    assert p.read(dest/'r4.json')['days']==first['days']
    next_day='2026-12-23'
    prices(tmp_path,ticker,at(next_day,'07:35'))
    assert p.update(tmp_path,ticker,at(next_day,'08:45'),store=store)['status']=='MISSING'
    assert p.update(tmp_path,ticker,at(next_day),store=store)['status']=='PREOPEN'
    assert not watchlist.selected_report(tmp_path,ticker,next_day,at(next_day))
    prices(tmp_path,ticker,at(next_day,'16:40'))
    assert p.update(tmp_path,ticker,at(next_day,'16:46'),store=store)['status']=='MARKED'
    latest=p.read(dest/'r4.json')
    assert latest['days'][:-1]==first['days'] and latest['missingDecisions']==[p.FIRST,next_day]
    assert latest['days'][-1]['date']==next_day and latest['days'][-1]['equity']==first['equity']
    frozen=p.read(dest/'r4-origin.json')
    frozen['rows'][0]['bars'][0]['low']-=1
    p.save(dest/'r4-origin.json',frozen)
    assert p.update(tmp_path,ticker,at(next_day,'16:47'),store=store)['status']=='MISSING'
    assert p.read(dest/'r4.json')==latest


def fake_price_turn(when,calls):
    def infer(dest,packet,**kw):
        assert set(packet)=={'PRICE'} and len(packet['PRICE'])==20
        assert kw['web'] is False and 0<kw['timeout']<=450
        calls.append(dest)
        dest.mkdir(parents=True,exist_ok=False)
        prompt=p.POLICY+'\nexample\n'+p.encode(packet)
        req=dict(input_sha256=p.sha(prompt),model=kw['model'],effort=kw['effort'],web=False,start=when.isoformat())
        p.save(dest/'request.json',dict(req,prompt=prompt))
        p.save(dest/'answer.json',dict(req,answer=answer(),end=when.isoformat(),web_searches=0))
        return answer()
    return infer


@pytest.mark.parametrize('ticker',p.SYMBOLS)
def test_paper_cover_refreshes_before_dispatch_and_never_overwrites_a_turn(tmp_path,store,monkeypatch,ticker):
    from tools import paper_supplement as extra
    if ticker==p.SAMSUNG:
        p.choose(tmp_path,ticker,'s1',1)
    day='2026-12-22'
    when=at(day,extra.START[ticker])
    p.STATE.mkdir()
    if ticker==p.OCI:
        p.save(p.STATE/'status'/day/'decision.json',dict(date=day,status='FAILED'))
    calls=[]
    fetched=[]
    def sync(home,key,timeout):
        assert key==ticker and timeout>0
        fetched.append(key)
        prices(home,key,when)
        path=home/key/'prices.json'
        p.save(path,dict(p.read(path),daily=dict(through=p.FIRST,closeVerified=True)))
    def prior(db,key,sessions,cutoff):
        assert sessions[-1].date==p.FIRST and cutoff<=p.instant(when.isoformat())
        return dict(PRICE=[[100,100,100,100,1]]*20),200000
    monkeypatch.setattr(p,'prior_input',prior)
    kwargs=dict(clock=lambda:when,infer=fake_price_turn(when,calls),sync=sync)
    assert extra.prepare(tmp_path,ticker,when,store,**kwargs)=='PRICE_ONLY'
    assert extra.prepare(tmp_path,ticker,when,store,**kwargs)=='ALREADY_SAVED'
    assert fetched==[ticker] and len(calls)==1
    assert not extra.original(tmp_path,ticker,day).exists()
    if ticker==p.OCI:
        assert p.read(p.STATE/'status'/day/'decision.json')['status']=='FAILED'
    else:
        assert p.prepare(tmp_path,ticker,when,store,infer=lambda *a:pytest.fail())=='ALREADY_SAVED'
    assert p.opinion(tmp_path,ticker,day,when) is None
    assert p.update(tmp_path,ticker,at(day),store=store)['status']=='PREOPEN'
    path=p.folder(tmp_path,ticker)/(p.REPRESENTATIVES[ticker]+'.json')
    book=p.read(path)
    assert book['days'][-1]['decisionStatus']=='PRICE_ONLY' and book['missingDecisions']==[]
    plan=calls[0]/'plan.json'
    p.save(plan,dict(p.read(plan),completed=at(day,'08:50').isoformat()))
    assert p.update(tmp_path,ticker,at(day),store=store)['status']=='MISSING'
    assert p.read(path)==book


def test_cover_never_retries_started_primary_or_runs_outside_window(tmp_path,store):
    from tools import paper_supplement as extra
    key='005850'
    def forbidden(*args,**kwargs):
        pytest.fail('unexpected provider or inference')
    def run(when):
        return extra.prepare(tmp_path,key,when,store,clock=lambda:when,infer=forbidden,sync=forbidden)
    for time in ['08:27','08:50','10:30']:
        with pytest.raises(ValueError):
            run(at(time=time))
    assert run(at('2026-12-26','08:29'))=='CLOSED'
    extra.original(tmp_path,key,p.FIRST).mkdir(parents=True)
    assert run(at(time='08:29'))=='INCOMPLETE'
    p.choose(tmp_path,key,'base',1)
    assert run(at(time='08:30'))=='NOT_SELECTED'


def test_reconstruction_is_frozen_separate_and_cut_off_before_its_session(tmp_path,store,monkeypatch):
    from tools import paper_supplement as extra
    t='005850'
    when=at('2026-12-22','16:00')
    calls=[]
    def prior(db,key,sessions,cutoff):
        assert [s.date for s in sessions]==[p.HISTORY_END]
        assert cutoff==p.instant(p.FIRST+'T08:40:00+09:00')
        return dict(PRICE=[[100,100,100,100,1]]*20),200000
    monkeypatch.setattr(p,'prior_input',prior)
    def reconstruct():
        return extra.prepare(tmp_path,t,when,store,reconstruct=True,clock=lambda:when,
                             infer=fake_price_turn(when,calls),sync=lambda *a:pytest.fail())
    assert reconstruct()=='RECONSTRUCTED' and reconstruct()=='ALREADY_SAVED'
    assert len(calls)==1 and p.opinion(tmp_path,t,p.FIRST,when) is None
    with pytest.raises(ValueError):
        extra.load(tmp_path,t,p.FIRST,at())
    path=calls[0]/'plan.json'
    plan=p.read(path)
    for change in [dict(kind='PRICE_ONLY'),dict(through=p.FIRST),dict(asOf=when.isoformat()),
                   dict(decisionEligible=True),dict(source='bad'),dict(packet={'PRICE':[[1]*5]*20})]:
        p.save(path,dict(plan,**change))
        with pytest.raises(ValueError):
            extra.load(tmp_path,t,p.FIRST,when)
    p.save(path,plan)
    prices(tmp_path,t,when)
    assert p.update(tmp_path,t,when,store=store)['reason']=='NO_PLAN'


def test_oci_cover_respects_active_lock_and_running_status(tmp_path,store):
    from tools import paper_supplement as extra
    p.STATE.mkdir()
    when=at('2026-12-22','08:44')
    def forbidden(*args,**kwargs):
        pytest.fail('claimed OCI session must not be retried')
    def cover():
        return extra.prepare(tmp_path,p.OCI,when,store,clock=lambda:when,infer=forbidden,sync=forbidden)
    with extra.decision_lock(p.OCI),pytest.raises(BlockingIOError):
        cover()
    for status in ['RUNNING','PAPER_READY','ALREADY_SAVED']:
        p.save(p.STATE/'status'/'2026-12-22'/'decision.json',dict(date='2026-12-22',status=status))
        with pytest.raises(ValueError):
            cover()


def test_coverage_deadline_after_refresh_is_final(tmp_path,store,monkeypatch):
    from tools import paper_supplement as extra
    key='005850'
    when=at('2026-12-22','08:32')
    times=iter([when,at('2026-12-22','08:49'),at('2026-12-22','08:50')])
    def sync(home,ticker,seconds):
        prices(home,key,when)
        path=home/key/'prices.json'
        p.save(path,dict(p.read(path),daily=dict(through=p.FIRST,closeVerified=True)))
    monkeypatch.setattr(p,'prior_input',lambda *a:(dict(PRICE=[[100]*5]*20),200000))
    with pytest.raises(ValueError):
        extra.prepare(tmp_path,key,when,store,clock=lambda:next(times),sync=sync,
                      infer=lambda *a,**k:pytest.fail('never dispatch after deadline'))
    assert not extra.directory(tmp_path,key,'2026-12-22').exists()


def test_reconstructed_input_requires_explicit_first_link_then_replays_without_model(tmp_path,store,monkeypatch):
    from tools import paper_supplement as extra
    key=p.OCI
    when=at('2026-12-22','16:00')
    ready('2026-12-22')
    prices(tmp_path,key,when)
    def tape(store,ticker,sessions,cutoff):
        return {s.date:[[t,200000,200000,200000,200000,1] for t in p.labels(s,cutoff)] for s in sessions}
    monkeypatch.setattr(p,'history',tape)
    monkeypatch.setattr(p,'assess',lambda *a:dict(at=a[-1],status='MISSING'))
    assert p.update(tmp_path,key,when,store=store)['status']=='MARKED'
    path=p.folder(tmp_path,key)/'r4.json'
    saved=p.read(path)
    def seed(home,ticker,policy,at,old):
        row=dict(date=p.HISTORY_END,priorCompleteClose=200000,sessionStartMinute=540,continuousLast=919,
                 bars=[dict(minute=m,open=200000,high=200000,low=200000,close=200000,volume=1)
                       for m in (540,919)],signals=[],ids=['PRICE'],answer=answer(),gaps=378)
        return dict(ticker=ticker,policy=policy,rows=[row],beforeLink=old,linkedAt=at.isoformat(),
                    decisionModel=dict(model='gpt-6-luna',effort='max',revision=0))
    monkeypatch.setattr(p,'capture_origin',seed)
    evidence=dict(PRICE=[[100,100,100,100,1]]*20)
    monkeypatch.setattr(p,'prior_input',lambda *a:(evidence,200000))
    assert extra.prepare(tmp_path,key,when,store,reconstruct=True,clock=lambda:when,
                         infer=fake_price_turn(when,[]))=='RECONSTRUCTED'
    assert p.update(tmp_path,key,when,store=store)['status']=='MARKED'
    assert p.read(path)==saved
    monkeypatch.setattr(p,'prior_input',lambda *a:(evidence,210000))
    with pytest.raises(ValueError):
        p.link(tmp_path,key,when,store,include_reconstructed=True)
    assert p.read(path)==saved
    monkeypatch.setattr(p,'prior_input',lambda *a:(evidence,200000))
    assert p.link(tmp_path,key,when,store,include_reconstructed=True)['status']=='LINKED'
    assert p.update(tmp_path,key,when,store=store)['status']=='MARKED'
    linked=p.read(path)
    assert linked['missingDecisions']==[] and linked['days'][1]['decisionStatus']=='RECONSTRUCTED'
    assert not watchlist.selected_report(tmp_path,key,p.FIRST,when)
    plan=extra.directory(tmp_path,key,p.FIRST)/'plan.json'
    p.save(plan,dict(p.read(plan),priorClose=210000))
    assert p.update(tmp_path,key,when,store=store)['status']=='MISSING'
    assert p.read(path)==linked


R5_DAY='2026-12-24'


@pytest.fixture
def r5_book(tmp_path,store,monkeypatch):
    """OCI with a saved R5 plan for its first day."""
    from tools import swing_live_r5 as r5
    monkeypatch.setattr(r5,'HOME',tmp_path/'plans')
    monkeypatch.setattr(p,'HOME',tmp_path)
    store.cal.sessions[:]=[Session(day,i,'09:00','15:30') for i,day in enumerate(
        ['2026-12-18','2026-12-21','2026-12-22','2026-12-23',R5_DAY])]
    store.config['coverage']['to']='2026-12-31'
    prices(tmp_path,p.OCI,at(R5_DAY,'07:35'))
    def write(**changes):
        plan=dict(version=1,policy='r5',ticker=p.OCI,date=R5_DAY,completed=R5_DAY+'T08:21:00+09:00',
            priorClose=200000,status='ALLOW',levels=[5,7,9,12,16,20],weights=[7,8,10,15,25,35],targets=[],stop=5,
            stopFrom=6,hold=10,exitAt='close',veto=True,recipe=r5.RECIPE,sources={},packet='x')
        p.save(r5.path(p.OCI,R5_DAY),dict(plan,**changes))
    write()
    return write


def test_r5_ladder_and_exits_equal_the_live_rule(store):
    import json, random, subprocess
    from tools import swing_live_r5 as r5
    rnd=random.Random(5)
    buys,sells=[],[]
    for _ in range(300):
        prior=rnd.randrange(100000,260000,100)
        plan=dict(levels=sorted(rnd.sample(range(1,32),6)),weights=[rnd.randint(1,16) for _ in range(6)],
            targets=rnd.choice([[],[3,5.5,7]]),stop=rnd.choice([2,5,7.5]),stopFrom=rnd.choice([1,6]),
            hold=rnd.randint(2,10),exitAt=rnd.choice(['open','close']))
        held=rnd.random()<.5
        shares=rnd.randint(1,30) if held else 0
        position=dict(anchor=prior+rnd.randrange(-9000,9000,100),stage=rnd.randint(1,6),sold=rnd.choice([0,0,1])) if held else None
        cash=rnd.randrange(100_000,10_000_000)
        allow=rnd.random()<.9
        buys.append(dict(state=dict(cash=cash,shares=shares,position=position and dict(position,plan=plan)),
            row=dict(priorCompleteClose=prior,allow=allow,plan=plan),live=dict(cash=cash,shares=shares,position=position and dict(position,r5=plan))))
        sells.append(dict(plan=plan,avg=prior*.9+rnd.random(),stage=rnd.randint(1,6),sold=rnd.randint(0,2),shares=rnd.randint(1,60),age=rnd.randint(0,10)))
    script="""import {restingBuys,exitTerms} from './tools/r5_paper.mjs';
let text='';for await(const part of process.stdin)text+=part;
const {buys,sells}=JSON.parse(text);
console.log(JSON.stringify({buys:buys.map(r=>restingBuys(r.state,r.row)),sells:sells.map(({shares,age,...r})=>exitTerms(r,shares,age))}));"""
    done=subprocess.run([p.NODE,'--input-type=module','-e',script],input=json.dumps(dict(buys=buys,sells=sells)),
                        capture_output=True,text=True,check=True,cwd=Path(__file__).parent.parent)
    paper=json.loads(done.stdout)
    from tools.swing_live_policy import engine
    costs=engine('costs')
    assert paper['buys']==[r5.ladder(r['row'],r['live'],costs['fee'],costs['slip'])['buys'] for r in buys]
    assert sum(map(len,paper['buys']))>300
    assert paper['sells']==[r5.exits(r['plan'],avg=r['avg'],qty=r['shares'],stage=r['stage'],sold=r['sold'],age=r['age']) for r in sells]


def test_r5_stop_in_the_minute_of_the_last_buy_sells_no_higher_than_that_buy(store):
    import json, subprocess
    script="""import {replayR5} from './tools/r5_paper.mjs';
const r5={levels:[5,7,9,12,16,20],weights:[7,8,8,11,12,10],targets:[],stop:5,stopFrom:6,hold:10,exitAt:'close'};
const falls=[190000,186000,182000,176000,168000,160000].map((price,i)=>({minute:540+i,open:200000,high:200000,low:price*.99,close:price,volume:1}));
const rows=[{date:'2026-12-24',priorCompleteClose:200000,continuousLast:919,sessionStartMinute:540,allow:true,r5,
  bars:[...falls,{minute:919,open:160000,high:160000,low:160000,close:160000,volume:1}]}];
console.log(JSON.stringify(replayR5(rows).events));"""
    done=subprocess.run([p.NODE,'--input-type=module','-e',script],capture_output=True,text=True,check=True,cwd=Path(__file__).parent.parent)
    events=json.loads(done.stdout)
    *buys,sold=events
    assert [e['price'] for e in buys]==[190000,186000,182000,176000,168000,160000]
    average=sum(e['price']*e['qty'] for e in buys)/sum(e['qty'] for e in buys)
    assert average*.95>160000        # the stop line is already above the last buy
    assert (sold['minute'],sold['reason'],sold['price'])==(545,'STOP',160000)


def test_r5_is_only_for_oci():
    assert 'r5' in p.policies(p.OCI)
    assert all('r5' not in p.policies(t) for t in p.SYMBOLS if t!=p.OCI)


def test_r5_book_starts_on_its_first_plan_and_keeps_r4_as_comparison(tmp_path,r5_book,store,monkeypatch):
    day=R5_DAY
    ready(p.FIRST)
    dest=p.folder(tmp_path,p.OCI)
    prices(tmp_path,p.OCI,at(time='07:35'))
    assert p.update(tmp_path,p.OCI,at(p.FIRST),None,store)['status']=='PREOPEN'
    p.choose(tmp_path,p.OCI,'r5',1)
    prices(tmp_path,p.OCI,at(day,'07:35'))
    assert p.update(tmp_path,p.OCI,at(day,'08:49'),None,store)['reason']=='NO_PLAN'
    assert not (dest/'days'/(day+'.json')).exists()
    assert p.update(tmp_path,p.OCI,at(day),None,store)['status']=='PREOPEN'
    book=p.read(dest/'r5.json')
    assert (book['startedOn'],book['date'],book['net'],book['missingDecisions'])==(day,day,0,[])
    frozen=p.read(dest/'days'/(day+'.json'))
    assert frozen['decision']['allow'] is True and frozen['decision']['plan']['levels']==[5,7,9,12,16,20]
    r5_book(status='WAIT')      # a later edit of the source cannot change the day
    assert p.r5_decision(tmp_path,p.OCI,day,at(day,'10:12'))==frozen['decision']
    assert watchlist.selected_report(tmp_path,p.OCI,day,at(day,'08:55'))=='PREOPEN'
    attempt=(dest/'scheduled.json').read_bytes()
    assert p.update(tmp_path,p.OCI,at(day),'r4',store,scheduled=True)['automatic'] is True
    assert (dest/'scheduled.json').read_bytes()==attempt        # the selected book proves the hourly run
    assert p.selection(tmp_path,p.OCI)['policy']=='r5'


@pytest.mark.parametrize('change',[None,dict(weights=[50,50,10,10,10,10]),dict(completed='2026-12-24T08:55:00+09:00'),dict(recipe='other')])
def test_r5_day_without_a_usable_plan_never_buys(tmp_path,r5_book,store,change):
    from tools import swing_live_r5 as r5
    r5.path(p.OCI,R5_DAY).unlink() if change is None else r5_book(**change)
    p.choose(tmp_path,p.OCI,'r5',1)
    p.update(tmp_path,p.OCI,at(R5_DAY),None,store)
    book=p.read(p.folder(tmp_path,p.OCI)/'r5.json')
    assert book['missingDecisions']==[R5_DAY]
    assert book['fills']==[]
    assert not watchlist.selected_report(tmp_path,p.OCI,R5_DAY,at(R5_DAY,'08:55'))


@pytest.mark.parametrize('risk,action,allow',[('HIGH','ALLOW',False),('LOW','AVOID',False),('MEDIUM','WAIT',True)])
def test_r5_paper_uses_the_same_morning_veto(tmp_path,r5_book,store,monkeypatch,risk,action,allow):
    monkeypatch.setattr(p,'opinion',lambda *args:dict(answer=dict(action=action,risk=risk)))
    assert p.r5_decision(tmp_path,p.OCI,R5_DAY,at(R5_DAY))['allow'] is allow


@pytest.mark.parametrize('name',['noBuyDates','laterNoBuyDates'])
def test_r5_paper_holds_new_buys_on_the_live_no_buy_dates(tmp_path,r5_book,store,monkeypatch,name):
    from tools.swing_events import CALENDAR
    from tools.swing_live_policy import Config
    assert set(p.no_buy_days(p.OCI))==set(Config.no_buy_dates)
    monkeypatch.setitem(CALENDAR[name],R5_DAY,'example')
    assert p.r5_decision(tmp_path,p.OCI,R5_DAY,at(R5_DAY))['allow'] is False


# The PC was off in the evening: the rest of the day arrives with the next morning's collection.

@pytest.fixture
def cut(tmp_path,store,monkeypatch):
    """OCI with bars that carry the time at which they were received."""
    ticker,received=p.OCI,{}
    price=lambda day,t:[200000,200500,199000,200000+int(t[2:4])*5*(t<'151900'),10]

    def tape(store,ticker,sessions,cutoff):
        out={}
        for s in sessions:
            rows=[[t,*price(s.date,t)] for t in p.labels(s,cutoff)
                  if received.get((s.date,t),'')<=cutoff and (s.date,t) not in gone]
            if rows:
                out[s.date]=rows
        return out

    gone=set()
    monkeypatch.setattr(p,'history',tape)
    dest=p.folder(tmp_path,ticker)

    def off(day,since,back):
        """Nothing from the minute `since` of that day on was received before `back`."""
        session=next(s for s in store.cal.sessions if s.date==day)
        for t in p.labels(session,p.instant(day+'T20:30:00+09:00')):
            if t>=since:
                received[day,t]=p.instant(back.isoformat())

    def refresh(day,time):
        when=at(day,time)
        prices(tmp_path,ticker,when)
        return p.update(tmp_path,ticker,when,store=store)['status']
    return SimpleNamespace(off=off,refresh=refresh,gone=gone,home=tmp_path,dest=dest,book=lambda:p.read(dest/'r4.json'),
                           path=lambda day:dest/'inputs'/(day+'.json'),input=lambda day:p.read(dest/'inputs'/(day+'.json')))


def test_a_day_that_the_pc_missed_from_noon_is_completed_the_next_day(cut):
    day,after='2026-12-21','2026-12-22'
    ready(day),ready(after)
    cut.off(day,'110400',at(after,'07:30'))
    assert cut.refresh(day,'11:04')=='INTRADAY'
    first=cut.input(day)
    assert not first['closed'] and 'late' not in first and [s['at'] for s in first['row']['signals']]==[600,660]
    assert cut.refresh(after,'08:52')=='PREOPEN'
    book,saved=cut.book(),cut.input(day)
    assert [(d['date'],d['status']) for d in book['days']]==[(day,'MARKED'),(after,'PREOPEN')]
    assert saved['late'] is True and saved['closed'] and saved['asOf']==p.instant(at(after,'08:52').isoformat())
    assert len(saved['row']['bars'])==380 and saved['row']['gaps']==0
    assert saved['row']['bars'][:124]==first['row']['bars'] and saved['row']['signals'][:2]==first['row']['signals']
    # Once complete it is frozen, and the day of today has no such mark.
    frozen=cut.path(day).read_bytes()
    assert cut.refresh(after,'15:46')=='MARKED' and cut.path(day).read_bytes()==frozen
    assert set(cut.input(after))=={'ticker','asOf','closed','row','digest'}


def test_a_day_that_was_complete_in_its_evening_keeps_the_prices_of_that_evening(cut,monkeypatch):
    day,after='2026-12-21','2026-12-22'
    ready(day),ready(after)
    assert cut.refresh(day,'11:04')=='INTRADAY'
    # Received at 16:00, but no paper run looked at it. One minute in the middle came only the next morning.
    cut.off(day,'110400',at(day,'16:00'))
    tape=p.history
    monkeypatch.setattr(p,'history',lambda store,ticker,sessions,cutoff:{
        d:[b for b in rows if (d,b[0])!=(day,'120000') or cutoff>=p.instant(at(after,'07:30').isoformat())]
        for d,rows in tape(store,ticker,sessions,cutoff).items()})
    assert cut.refresh(after,'08:52')=='PREOPEN'
    saved=cut.input(day)
    assert saved['asOf']==p.instant(day+'T20:30:00+09:00') and saved['row']['gaps']==1
    assert set(saved)=={'ticker','asOf','closed','row','digest'}


def test_a_past_day_that_is_still_incomplete_or_was_changed_stays_missing(cut,monkeypatch):
    day,after='2026-12-21','2026-12-22'
    ready(day),ready(after)
    cut.off(day,'110400',at(after,'07:30'))
    assert cut.refresh(day,'11:04')=='INTRADAY'
    saved=cut.path(day).read_bytes(),(cut.dest/'r4.json').read_bytes()

    def refused():
        return cut.refresh(after,'08:52')=='MISSING' and saved==(cut.path(day).read_bytes(),(cut.dest/'r4.json').read_bytes())
    cut.gone.add((day,'151900'))
    assert refused()                    # the last minute never came
    cut.gone.clear()
    cut.gone.add((day,'100000'))
    assert refused()                    # a saved minute is gone
    cut.gone.clear()
    tape=p.history

    def revised(count):
        minutes=['091500','091600','091700','091800'][:count]
        return lambda *a:{d:[[t,o-100*(d==day and t in minutes),*rest] for t,o,*rest in rows] for d,rows in tape(*a).items()}
    monkeypatch.setattr(p,'history',revised(4))
    assert refused()                    # more than three minutes differ
    monkeypatch.setattr(p,'history',revised(3))
    assert cut.refresh(after,'08:52')=='PREOPEN'
    assert cut.input(day)['revised']==[555,556,557] and cut.input(day)['late'] is True


def test_a_day_of_which_nothing_came_is_completed_only_when_its_minutes_arrive(cut):
    day,after='2026-12-21','2026-12-22'
    ready(day),ready(after)
    cut.off(day,'090000',at(after,'07:30'))
    cut.gone.update((day,t) for t in p.labels(Session(day,1,'09:00','15:30'),p.instant(day+'T20:30:00+09:00')))
    assert cut.refresh(after,'08:52')=='MISSING'
    assert p.read(cut.dest/'r4-status.json')['reason']=='UNVERIFIED'
    assert not cut.path(day).exists() and not (cut.dest/'r4.json').exists()
    cut.gone.clear()
    assert cut.refresh(after,'08:52')=='PREOPEN'
    assert cut.input(day)['late'] is True and len(cut.input(day)['row']['bars'])==380


def test_an_hour_that_arrived_late_is_graded_from_the_bars_before_it(cut,monkeypatch):
    """The prices after an hour are changed completely. The grade of that hour stays the same."""
    day,after='2026-12-21','2026-12-22'
    ready(day),ready(after)
    cut.off(day,'090000',at(after,'07:30'))
    tape=p.history

    def signals(change_from):
        monkeypatch.setattr(p,'history',lambda *a:{d:[[t,*([150000]*4 if d==day and t>=change_from else ohlc),v]
            for t,*ohlc,v in rows] for d,rows in tape(*a).items()})
        for path in (cut.path(day),cut.path(after),cut.dest/'r4.json'):
            path.unlink(missing_ok=True)
        assert cut.refresh(after,'08:52')=='MISSING'        # the opening price of today does not fit the changed close
        return cut.input(day)['row']['signals']
    plain=signals('151900')
    assert [s['at'] for s in plain]==[600,660,720,780,840,900] and {s['status'] for s in plain}=={'OK'}
    for i,hour in enumerate(('100000','110000','120000','130000','140000','150000')):
        changed=signals(hour)
        assert changed[:i+1]==plain[:i+1]
        assert all(new!=old for new,old in zip(changed[i+1:],plain[i+1:],strict=True))


@pytest.mark.parametrize('days_off',[1,2])
def test_whole_days_without_the_pc_end_with_the_books_of_today(cut,store,monkeypatch,days_off):
    """Without a plan the linked book holds over those days. A book that was never linked stops, as before."""
    first,*lost,after=['2026-12-21','2026-12-22','2026-12-23','2026-12-24'][:2+days_off]
    store.cal.sessions.append(Session('2026-12-24',4,'09:00','15:30'))
    ready(first),ready(after)
    assert cut.refresh(first,'15:46')=='MARKED'
    row=dict(date='2026-12-18',priorCompleteClose=200000,sessionStartMinute=540,continuousLast=919,
             bars=[dict(minute=m,open=200000,high=200000,low=200000,close=200000,volume=20) for m in (540,919)],
             signals=[],ids=['PRICE'],answer=answer(),gaps=378)
    monkeypatch.setattr(p,'capture_origin',lambda home,ticker,policy,when,old:dict(ticker=ticker,policy=policy,rows=[row],
        beforeLink=old,linkedAt=when.isoformat(),decisionModel=dict(model='gpt-6-luna',effort='max',revision=0)))
    for day in lost:
        cut.off(day,'090000',at(after,'07:30'))
    alone=(cut.dest/'r4.json').read_bytes()
    when=at(after)
    prices(cut.home,p.OCI,when)
    assert p.update(cut.home,p.OCI,when,store=store)['reason']=='NO_PLAN' and (cut.dest/'r4.json').read_bytes()==alone
    prices(cut.home,p.OCI,at(first,'16:46'))
    assert p.link(cut.home,p.OCI,at(first,'16:46'),store)['status']=='LINKED'
    assert cut.refresh(after,'08:52')=='PREOPEN'
    book=cut.book()
    assert [(d['date'],d['status'],d.get('decisionStatus')) for d in book['days'][2:]]==[
        *((day,'MARKED','MISSING') for day in lost),(after,'PREOPEN',None)]
    assert book['missingDecisions']==lost and all(cut.input(day)['late'] is True for day in lost)
    assert cut.refresh(after,'15:46')=='MARKED' and cut.book()['days'][:-1]==book['days'][:-1]


@pytest.mark.parametrize('days_off',[1,2])
def test_a_day_off_that_nobody_announced_leaves_the_book(cut,store,days_off):
    """The morning saves the day as one before the open. The corrected calendar does not have it any more."""
    first,*off,after=['2026-12-21','2026-12-22','2026-12-23','2026-12-24'][:2+days_off]
    store.cal.sessions.append(Session('2026-12-24',4,'09:00','15:30'))
    for day in (first,*off,after):
        ready(day)
    assert cut.refresh(first,'15:46')=='MARKED'
    book=cut.book()
    for day in off:
        cut.gone.update((day,t) for t in p.labels(Session(day,1,'09:00','15:30'),p.instant(day+'T20:30:00+09:00')))
        assert cut.refresh(day,'08:52')=='PREOPEN' and cut.book()['date']==day
        assert cut.refresh(day,'15:46')=='MISSING' and cut.book()['date']==day
        store.cal.sessions[:]=[s for s in store.cal.sessions if s.date!=day]
    assert cut.refresh(after,'08:52')=='PREOPEN'
    now=cut.book()
    assert [d['date'] for d in now['days']]==[first,after] and now['date']==after and now['days'][:1]==book['days']
    assert now['sources'][:1]==book['sources'] and now['fills'][:len(book['fills'])]==book['fills']
    assert cut.refresh(after,'15:46')=='MARKED' and cut.book()['days'][:1]==book['days']


def test_only_a_day_without_any_price_can_leave_the_book(cut,store):
    first,day,after='2026-12-21','2026-12-22','2026-12-23'
    for one in (first,day,after):
        ready(one)
    assert cut.refresh(first,'15:46')=='MARKED'
    assert cut.refresh(day,'11:04')=='INTRADAY'
    saved=(cut.dest/'r4.json').read_bytes()
    store.cal.sessions[:]=[s for s in store.cal.sessions if s.date!=day]
    assert cut.refresh(after,'08:52')=='MISSING' and (cut.dest/'r4.json').read_bytes()==saved


def test_an_r5_day_without_the_pc_holds_no_new_buys(tmp_path,r5_book,store,monkeypatch):
    """R5 has no plan of a day on which the PC was off. The day counts as one without a decision."""
    after='2026-12-28'
    store.cal.sessions.append(Session(after,5,'09:00','15:30'))
    back=p.instant(after+'T07:30:00+09:00')
    monkeypatch.setattr(p,'history',lambda store,ticker,sessions,cutoff:{s.date:[[t,200000,200000,150000,200000,10]
        for t in p.labels(s,cutoff)] for s in sessions if s.open_at<cutoff and (s.date!=R5_DAY or cutoff>=back)})
    from tools import swing_live_r5 as r5
    r5.path(p.OCI,R5_DAY).unlink()
    p.choose(tmp_path,p.OCI,'r5',1)
    prices(tmp_path,p.OCI,at(after,'07:35'))
    assert p.update(tmp_path,p.OCI,at(after),None,store)['status']=='PREOPEN'
    dest=p.folder(tmp_path,p.OCI)
    book=p.read(dest/'r5.json')
    assert [d['status'] for d in book['days']]==['MARKED','PREOPEN'] and book['missingDecisions']==[R5_DAY,after]
    assert book['fills']==[] and p.read(dest/'inputs'/(R5_DAY+'.json'))['late'] is True
