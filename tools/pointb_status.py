"""Read-only local paper board, with no access to API keys or provider payloads."""
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
from html import escape
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import subprocess
from xml.etree import ElementTree
from zoneinfo import ZoneInfo

from tools.decision_model import checked

KST=ZoneInfo('Asia/Seoul')
BASE=Path.home()/'.local/state/prism-agent-db1/paper'
TASKS=[('collect','08:10','거시·기업 수집',30),('verify','08:35','조회 확인',40),('decision','08:40','AI 모의 판단',50)]
LABEL={'MISSING':'미실행','CLOSED':'휴장','RUNNING':'진행 중','COLLECTED':'수집 완료',
       'VERIFIED':'7개 항목 확인','PARTIAL':'요약 일부 확인','PRICE_ONLY':'가격·거래량 판단 예정','FAILED':'실패','PAPER_READY':'호가 저장','ALREADY_SAVED':'저장됨',
       'OVERDUE':'시한 경과','PENDING':'실행 전','UNKNOWN':'확인 불가'}


def word(task,status):
    # A partial collection has lost a part. A partial check has confirmed the rest.
    return '자료 일부 누락' if (task,status)==('collect','PARTIAL') else LABEL.get(status,'확인 불가')


def load(path):
    try:
        return json.loads(path.read_bytes())
    except FileNotFoundError:
        return {}
    except (OSError,ValueError):
        return {'status':'UNKNOWN'}


def enabled(action):
    try:
        r=subprocess.run(['/mnt/c/Windows/System32/schtasks.exe','/query','/tn',
            'PRISM-WSL-Reference-'+action,'/xml'],timeout=3,capture_output=True,check=True)
        doc=ElementTree.fromstring(r.stdout.decode('utf-8','replace').split('?>',1)[-1])
        value=doc.findtext('{*}Settings/{*}Enabled')
        trigger=doc.find('{*}Triggers/{*}CalendarTrigger')
        if value=='false' or (trigger is not None and trigger.findtext('{*}Enabled')=='false'):
            return '꺼짐'
        args=doc.findtext('{*}Actions/{*}Exec/{*}Arguments','')
        unit='refresh' if action=='collect' else action
        at=next(time for name,time,*_ in TASKS if name==action)
        # Task Scheduler omits Enabled when it has the default true value.
        if (trigger is not None and doc.find('{*}Settings') is not None
                and args.endswith(' start prism-agent-reference-'+unit+'.service')
                and trigger.findtext('{*}StartBoundary','')[11:16]==at):
            return '켜짐'
        return '설정 확인'
    except (OSError,subprocess.SubprocessError,ElementTree.ParseError):
        return '확인 불가'


def local(value):
    return datetime.fromisoformat(value).astimezone(KST).strftime('%H:%M:%S') if value else '—'


def history_row(root, daydir, at, *, show_model=False):
    day=daydir.name
    dec=load(daydir/'decision.json')
    verify=load(daydir/'verify.json')
    state=dec.get('status','MISSING') if dec.get('date')==day else 'MISSING'
    row=dict(date=day,status=state if state in LABEL else 'UNKNOWN')
    if state=='FAILED' and verify.get('date')==day and verify.get('status')=='FAILED':
        row['reason']='VERIFY_FAILED'
    if state not in ('PAPER_READY','ALREADY_SAVED'):
        return row
    plan=load(root/'sessions'/day/'plan.json')
    try:
        end=datetime.fromisoformat(plan['completed'])
        local_end=end.astimezone(KST)
        answer=plan['answer']
        if (plan['date']==day==local_end.date().isoformat() and plan['mode']=='PAPER_ONLY'
                and plan['decisionEligible'] is False and end.tzinfo and end<=at
                and (8,40)<=(local_end.hour,local_end.minute)<(8,50)
                and answer['action'] in ('ALLOW','WAIT','AVOID') and answer['risk'] in ('LOW','MEDIUM','HIGH')
                and all(isinstance(answer[k],str) for k in ('rationale','warning'))):
            row.update(completed=local_end.isoformat(timespec='seconds'),
                       **{k:answer[k][:1000] for k in ('action','risk','rationale','warning')})
            # Keep model metadata out of the next day's PREVIOUS_DECISIONS prompt.
            if show_model and 'decisionModel' in plan:
                try:
                    profile = checked(plan['decisionModel'])
                    row.update(model=profile['model'],effort=profile['effort'])
                except ValueError:
                    pass
            info=plan.get('inputs')
            if (isinstance(info,dict) and info.get('mode') in ('REFERENCE','PRICE_ONLY','PRICE_INDEX')
                    and all(type(info.get(k)) is int and 0<=info[k]<=7 for k in ('today','prior','history'))):
                row['inputs']={k:info[k] for k in ('mode','today','prior','history')}
                if 'INDEX_CLOSE' in plan.get('ids',[]):
                    row['inputs']['indexClose']=True
            return row
    except (ValueError,KeyError,TypeError):
        pass
    return dict(date=day,status='UNKNOWN')


def summary(root,at,query=enabled):
    today=at.date().isoformat()
    rows=[]
    # Each question starts a Windows program from WSL, about 0.1 seconds. Together they take as long as one.
    with ThreadPoolExecutor(len(TASKS)) as pool:
        switched=list(pool.map(query,[name for name,*_ in TASKS]))
    for (name,scheduled,label,end),on in zip(TASKS,switched):
        rec=load(root/'status'/today/(name+'.json'))
        state=rec.get('status')
        if not state:
            state='CLOSED' if at.weekday()>=5 else 'PENDING' if at.strftime('%H:%M')<scheduled else 'MISSING'
        if state in ('RUNNING','MISSING') and (at.hour,at.minute)>=(8,end):
            state='OVERDUE'
        rows.append(dict(task=name,name=label,time=scheduled,enabled=on,status=state,
            started=local(rec.get('start')),ended=local(rec.get('end')),error=rec.get('error')))
        if name=='collect' and state=='PARTIAL':
            rows[-1]['missing']=rec.get('missing')
    plan=load(root/'sessions'/today/'plan.json')
    details={}
    if plan.get('mode')=='PAPER_ONLY' and plan.get('date')==today:
        details={k:plan[k] for k in ('priorClose','buys','sells','basis')}
        details.update({k:plan['answer'][k] for k in ('risk','action','warning','rationale')})
    recent=[]
    history=[]
    for daydir in sorted((root/'status').glob('????-??-??'),reverse=True):
        if daydir.name>today or daydir.is_symlink():
            continue
        try:
            datetime.strptime(daydir.name,'%Y-%m-%d')
        except ValueError:
            continue
        history.append(history_row(root,daydir,at,show_model=True))
        recent.append([daydir.name]+[load(daydir/(k+'.json')).get('status','MISSING') for k,*_ in TASKS])
        if len(history)==7:
            break
    return dict(date=today,updated=at.isoformat(timespec='seconds'),rows=rows,plan=details,recent=recent,history=history)


def page(d):
    boxes=''
    for row in d['rows']:
        s=row['status']
        cls='bad' if s in ('FAILED','OVERDUE','UNKNOWN','MISSING') or (row['task'],s)==('collect','PARTIAL') else 'ok' if s in ('VERIFIED','COLLECTED','PAPER_READY') else ''
        boxes+=f"""<article><small>{row['time']} · 예약 {row['enabled']}</small>
        <h2>{row['name']}</h2><b class="{cls}">{word(row['task'],s)}</b>
        <p>{row['started']} → {row['ended']}</p></article>"""
    plan=d['plan']
    detail='오늘 저장된 모의 호가가 없습니다.'
    if plan:
        buy=' · '.join(f"{b['limit']:,}원 × {b['qty']}주" for b in plan['buys']) or '신규 매수 보류'
        sell=' · '.join(f'{v:,}원' for v in plan['sells']) or '해당 없음'
        basis='첫 지정가 체결 가정' if plan['basis']=='IF_FIRST_LIMIT_FILLED' else '모의 보유 평단 기준'
        detail=f"""<b>{escape(plan['action'])} · 위험 {escape(plan['risk'])}</b>
        <p>매수　{buy}</p><p>익절　{sell} ({basis})</p>
        <p>{escape(plan['rationale'])}</p><p>주의　{escape(plan['warning'])}</p>"""
    table=''.join('<tr><td>'+escape(day)+'</td>'+''.join('<td>'+word(task,s)+'</td>' for (task,*_),s in zip(TASKS,states))+'</tr>'
                  for day,*states in d['recent'])
    return f"""<!doctype html><html lang="ko"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
    <meta http-equiv="refresh" content="60"><title>PRISM · 장전 현황</title>
    <style>body{{margin:auto;padding:4vw;max-width:940px;background:#f2f6fa;color:#162e46;font:16px/1.55 system-ui}}
    main{{display:grid;grid-template-columns:repeat(auto-fit,minmax(210px,1fr));gap:14px}}
    article,section{{background:white;padding:23px;border:1px solid #d9e5ed;border-radius:16px}}section{{margin-top:16px}}
    h2{{font-size:18px;margin:8px 0}}b{{font-size:21px}}small,p{{color:#50667d}}.ok{{color:#057459}}.bad{{color:#bb382d}}
    table{{font-size:14px;width:100%;text-align:left;border-collapse:collapse}}td,th{{padding:10px 3px;border-bottom:1px solid #e0e7ef}}</style>
    <small>PRISM　 /　 OCI홀딩스 010060　 /　 WSL 로컬</small><h1>{d['date']} 장전 현황</h1>
    <main>{boxes}</main><section><h2>포인트 B · 모의 계획</h2>{detail}</section>
    <section><h2>최근 실행</h2><table><tr><th>날짜</th><th>수집</th><th>확인</th><th>판단</th></tr>{table}</table></section>
    <p>한국 시간 {d['updated'][11:19]} 기준 · 1분마다 갱신 · 이 화면은 조회 전용입니다.</p></html>"""


class Handler(BaseHTTPRequestHandler):
    timeout=5
    def log_message(self,*args):
        pass

    def do_GET(self):
        if self.headers.get('Host') not in ('localhost:18789','127.0.0.1:18789') or self.path not in ('/','/status.json'):
            self.send_error(404)
            return
        data=summary(BASE,datetime.now(KST))
        html=self.path=='/'
        body=(page(data) if html else json.dumps(data,ensure_ascii=False)).encode()
        self.send_response(200)
        self.send_header('Content-Type',('text/html' if html else 'application/json')+'; charset=utf-8')
        self.send_header('Content-Security-Policy',"default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'")
        self.send_header('Cache-Control','no-store')
        self.send_header('Content-Length',str(len(body)))
        self.end_headers()
        self.wfile.write(body)


if __name__=='__main__':
    ThreadingHTTPServer(('127.0.0.1',18789),Handler).serve_forever()
