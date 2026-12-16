# WS0013 독립 시황 화면 후보

기준 커밋은 5b4dab5e입니다. 독립 서비스 #85의 5a954691d6837091670c018db4f102c55b36eb0c와 HTTP로만 연결합니다.
PRISM_MI_PORT를 지정하지 않으면 기존 화면과 저장소를 사용합니다. 지정하면 서버가 127.0.0.1에서만
/v1/today와 /v1/chart를 순서대로 읽습니다. 기본 허용 자료는 archive이고 모의 시험 전용 설정은 PRISM_MI_LANE=fixture입니다.
요청당 3초, 응답당 2 MiB, 동시 화면 조회 3건까지입니다. 오류 때 기존 저장소로 우회하지 않습니다.

오늘은 서비스 시각, 과거 날짜는 한국 시간 해당 일말까지 공개된 자료입니다. 이전 요약은 시장과 선택 종목을
합쳐 20건씩, 기준일은 전체 100건씩 표시합니다. 페이지와 차트는 같은 공개 기준 시각을 사용합니다.
뒤늦게 추가된 자료는 다시 조회해 확인합니다. 당시 DB 존재나 매매 판단을 입증하지 않습니다.
업종과 테마는 기준일 전체 자료이며 종목별 연결 정보는 제공되지 않습니다.
차트는 최근 유효 관측값 최대 100건입니다. 수집 후 경과 일수와 마지막 관측일을 표시합니다.
휴장일이나 지표별 갱신 주기를 추정하지 않습니다.

## 격리 미리보기 절차

후보 작업 트리 루트에서 Bash로 실행합니다. 신뢰하는 단일 호스트에서만 사용합니다.
8285가 사용 중이면 중단합니다. 기존 서비스, 프록시, 운영 설정 파일을 사용하지 않습니다.
매번 새 임시 루트에 모의 자료만 넣습니다. 앱 저장소($work/dashboard)에는 010060의 모의 시세와 모의 재생을,
독립 시황 저장소($work/db)에는 시황 자료를 준비합니다. 앱 저장소가 빠지면 시황 외 탭은 503을 반환합니다. 아래 첫 블록은 로컬 파일 준비만 수행합니다.

```bash
set -eu
umask 077
work=$(node --max-old-space-size=160 tests/fixtures/ws0013-preview.mjs)
[[ "$work" =~ ^/tmp/prism-ws0013-[a-zA-Z0-9]{6}$ ]]
test -s "$work/dashboard/4_local_database/prism.sqlite"
ref="$HOME/prism_swing/.worktrees/mi-independent-service-20261216"
test "$(git -C "$ref" rev-parse HEAD)" = 5a954691d6837091670c018db4f102c55b36eb0c
export PYTHONDONTWRITEBYTECODE=1
python3 - "$work" <<'PY'
import datetime as dt, json, pathlib, sys
root = pathlib.Path(sys.argv[1])
now = dt.datetime.now(dt.timezone(dt.timedelta(hours=9)))
today = now.date().isoformat()
rows, sessions = [], []
for n in range(3):
    d = (now - dt.timedelta(days=n)).date().isoformat()
    base = dict(report_date=d, captured_at=d+'T00:00:00+09:00', phase='reconstructed')
    rows.append(dict(base, indicators=[dict(id='NASDAQCOM', source='FRED', value=100+n,
        observationDate=d, observedAt=base['captured_at'])],
        executive_summary=dict(items=[dict(text='모의 시장 요약 '+d)])))
    rows.append(dict(base, ticker='010060', sections=[dict(id='company', summary='모의 기업 자료 '+d,
        sources=[dict(url='https://example.invalid/', title='모의 출처')])]))
    if n:
        sessions.append([d,[['090000',2,4,1,2+n,10],['090100',3,4,1,3,15]]])
job = dict(source='perplexity', target='SECTOR.solar', date=today)
body = dict(results=[dict(title='모의 업종', snippet='태양광 시험 자료', url='https://example.invalid/')])
for name, obj in [('daily',rows),('bars',dict(ticker='010060',version=1,sessions=sessions)),
        ('sector',dict(max_requests=1,budget=1,costs=dict(perplexity=1),items=[dict(job=job,code=200,body=body)]))]:
    (root/name).write_text(json.dumps(obj))
PY
mi_fixture() (cd "$ref" && python3 -B -m mi_service --root "$work/db" "$@")
mi_fixture init
mi_fixture import "$work/daily"
mi_fixture import "$work/bars"
mi_fixture fixture-update "$work/sector"
```

같은 셸에서 실행합니다. 두 프로세스 모두 이 미리보기 전용입니다. Ctrl-C로 종료합니다.

```bash
python3 - "$ref" "$work" <<'PY'
import json, os, socket, subprocess, sys
ref, root = sys.argv[1:]
with socket.socket() as s:
    s.bind(('127.0.0.1',8285))
api = subprocess.Popen([sys.executable,'-B','-m','mi_service','--root',root+'/db','serve','--port','0'],
                       cwd=ref, stdout=subprocess.PIPE, text=True)
try:
    info = json.loads(api.stdout.readline())
    assert info['lane']=='fixture'
    env = dict(PATH=os.environ['PATH'], HOME=root, PRISM_STORAGE_ROOT=root+'/dashboard',
               PRISM_LOCAL_HOST='127.0.0.1', PRISM_LOCAL_PORT='8285',
               PRISM_MI_PORT=str(info['port']), PRISM_MI_LANE='fixture')
    subprocess.run(['node','--max-old-space-size=160','server/local-dashboard.mjs'], env=env, check=True)
finally:
    api.terminate()
    api.wait(timeout=5)
PY
```

http://127.0.0.1:8285/#/market-intelligence 에서 모의 표시, 거시·업종·기업, 이전 요약, 일봉·분봉과
나스닥 차트를 확인합니다. 010120으로 바꾸면 기업·종목 차트는 비고 시장 자료는 유지됩니다.
실전투자현황에서도 두 종목 모두 HTTP 200을 확인합니다. 010060은 2026-12-15~16 모의 시세,
010120은 저장 가격 없음으로 표시됩니다. 정책 탭은 010060에서 [MOCK] 재생을 표시합니다.
이 미리보기의 모든 가격과 체결은 시험용입니다. 다른 탭과 모바일 화면을 확인하고 종료 후 임시 경로만 폐기합니다. 미리보기 확인 후 독립 검토를 진행합니다.

## 로컬 검증

Node 22.24.0에서 아래 순서로 실행합니다. 각 파일은 별도 프로세스입니다.
새 검사는 실제 로컬 요청 처리기와 화면 모듈을 사용하고 외부 HTTP 전송과 브라우저 문서 객체만 대체합니다.
실제 소켓과 브라우저 확인은 위 미리보기에서 별도로 수행합니다.

```bash
node --max-old-space-size=160 --experimental-test-isolation=none --test --test-concurrency=1 tests/gui-mi-reader.test.mjs
node --max-old-space-size=160 --experimental-test-isolation=none --test --test-concurrency=1 tests/gui-snapshot.test.mjs
LC04_IN_PROCESS=1 node --max-old-space-size=160 --test-name-pattern='^scheduled worker, durable claim' tests/local-market-intelligence-worker.test.mjs
git diff --check
```
