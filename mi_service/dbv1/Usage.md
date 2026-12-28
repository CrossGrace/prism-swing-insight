# Codex용 WSL 로컬 API 사용법

대상은 한국 거래일의 거시 자료와 OCI홀딩스(010060)입니다. 한국 시간 08:10에 수집하고 08:35에 조회를 검증합니다. 08:40이 되면 검증 기한이 지납니다. 모든 호출은 WSL 안에서 `127.0.0.1:18787`로 보냅니다. 이 문서를 읽는 것만으로 예약을 등록하거나 유료 수집을 실행하지 않습니다.

## 실행 전 확인

- WSL Ubuntu에서 실행합니다. 기존 로컬 서비스와 별도인 DB1 인스턴스를 사용합니다. 외부 저장소, GitHub Actions 수집, 원격 서버, 이전 대시보드로 우회하지 않습니다.
- 수집 원천은 FRED와 Perplexity입니다. Perplexity 비용이 발생할 수 있습니다. 저장과 조회는 WSL에 한정합니다. 토큰, 환경 파일, 외부 응답 원문은 로그나 커밋에 넣지 않습니다.
- 이 작업은 참고 자료를 수집합니다. 참고 조회의 `decisionEligible=false`를 확인합니다. 매수·매도·모의 판단·알림을 실행하지 않습니다.
- 아래 예제는 같은 Bash 세션에서 실행합니다. 작업 디렉터리의 코드는 배포본을 사용합니다. 예약 시각을 직접 판단할 때는 서울 시간을 사용합니다.

```bash
set -eu
umask 077
export TZ=Asia/Seoul
rt="$HOME/.local/state/prism-agent-db1"
db="$HOME/.local/bin/prism-agent-db"
cd "$rt/release"
systemctl --user is-active prism-agent-db1.service
git rev-parse --short HEAD
today=$(date +%F)
```

## 호출 구분

| 작업 | 경로 | 권한 | 판정 |
|---|---|---|---|
| 거시·기업 갱신 | POST /api/collection/reference | writer | 당일 자료와 응답 상태를 확인합니다. |
| 거시·기업 저장 상태 | GET /api/collection/reference?target_date=YYYY-MM-DD | writer | 저장된 두 ID와 완전성을 확인합니다. |
| 거시·기업 조회 | GET /api/intelligence/read | reader | 200, JSON 또는 Markdown으로 확인합니다. |
| 시장 가격 | GET /api/market/read | reader | 200, JSON 또는 PNG입니다. |
| 패턴 검색 | GET /api/pattern/search | reader | JSON의 상태와 표본 수를 확인합니다. |
| 승인된 KIS 수신본 반영 | POST /api/collection/run | writer | 202는 접수입니다. |
| KIS 반영 결과 | GET /api/collection/runs/{run_id} | writer | SUCCEEDED와 실제 건수를 대조합니다. |

인증은 Bearer 방식입니다. 실행 도구가 역할별 비공개 파일을 읽습니다. 키 값을 출력하지 마십시오. KIS 반영 API는 고정된 수신본을 검증합니다. 이 호출로 새 시세를 내려받거나 거시·기업 자료를 갱신할 수 없습니다.

## 예약 연결 방식

- 기존 Windows 로컬 작업 이름은 `PRISM-WSL-Reference-collect`와 `PRISM-WSL-Reference-verify`입니다. 이름만으로 활성 상태를 판단하지 않습니다. PowerShell에서 `Get-ScheduledTask -TaskName 'PRISM-WSL-Reference-*'`로 실제 상태를 확인합니다.
- 08:10에는 WSL에서 `systemctl --user start prism-agent-reference-refresh.service`를 실행합니다. 이 서비스가 아래의 refresh 명령으로 POST를 보냅니다. 서버 내부의 `prism-agent-reference-collect.service`를 예약에서 직접 시작하지 않습니다.
- 08:35에는 `systemctl --user start prism-agent-reference-verify.service`를 실행합니다. 이 서비스는 읽기 전용입니다. 수집과 조회를 각각 한 곳에서만 예약합니다.

## 08:10 수집

승인된 로컬 예약에서만 아래 한 줄을 실행합니다. 날짜를 생략하면 서울의 오늘을 사용합니다. 이 명령이 HTTP 요청을 한 번 전송하고 완료를 기다립니다. 같은 실행에 수집기 명령을 다시 호출하지 않습니다.

```bash
"$db" refresh
```

- 요청 예시는 `{"symbol":"010060","target_date":"2026-12-21"}`입니다. 당일에만 유효합니다. 임의의 경로·검색어·종목·강제 재실행 인자를 전달하지 않습니다.
- WSL 서버는 `--reference-refresh`가 설정된 경우에만 전용 수집 서비스를 호출합니다. 실행 시각은 08:10 이상 08:30 미만입니다. 이미 수집을 마친 날은 저장 상태를 반환합니다.
- `COLLECTED`는 GLOBAL과 KR.010060 두 건을 저장했다는 의미입니다. 본문 검증까지 따로 진행합니다. `CLOSED`는 휴장으로 건너뜁니다. `MISSING`이나 `PARTIAL`은 미완료입니다.
- 자동 HTTP 재시도는 끕니다. 연결 자체가 거절된 경우에만 요청을 보내기 전에 최대 3.1초 동안 다시 연결합니다. 서비스 제한은 350초이며 클라이언트는 370초까지 기다립니다. 응답이 끊기면 아래 상태 확인부터 합니다. GET은 유료 검색을 호출하지 않습니다.

```bash
"$db" refresh-status "$today"
systemctl --user show prism-agent-reference-collect.service -p ActiveState -p Result -p ExecMainStatus
```

## 08:35 실제 조회 확인

별도 예약에서 아래 명령을 실행합니다. 검증기는 읽기 권한으로 JSON과 Markdown을 각각 HTTP GET 합니다. 수집이 실패했어도 검증은 독립적으로 실행합니다. 휴장일에는 한국거래소 달력에 따라 생략합니다.

```bash
systemctl --user start prism-agent-reference-verify.service
journalctl --user -u prism-agent-reference-verify.service --since today --no-pager -n 15
```

1. 당일 날짜와 저장된 두 ID가 조회 결과와 같아야 합니다. 전일 데이터를 대신 쓰지 않습니다.
2. GLOBAL의 overnight·events·domestic, KR.010060의 company·markets·sector·policy에 본문이 있어야 합니다. Markdown에서 같은 날짜의 두 제목도 확인합니다.
3. 로그의 `verified`와 시각을 확인합니다. 08:40 이상이면 기한 내 완료로 보고하지 않습니다. 단순 등록·접수·시작을 성공으로 보고하지 않습니다.
4. 참고 자료의 읽기 응답은 `status=partial`일 수 있습니다. 이는 실시간 판단이 가능한지와 별개입니다. 확인한 범위와 누락을 나누어 보고합니다.

## 원문 보관과 재검증

아래는 추가 과금 없이 2026-12-18 자료를 **지금 조회**하는 예시입니다. 먼저 상태를 확인하고 필요한 기간을 정합니다. `inputs`의 시작일은 포함되며 끝은 조회 시각의 서울 날짜입니다. 여러 날짜가 함께 나올 수 있습니다. 시장 가격과 패턴은 조회 시점 기준입니다.

```bash
"$db" refresh-status 2026-12-18
out=$(mktemp -d "$rt/inputs.XXXXXXXX")
"$db" inputs "$out/raw" --from 2026-12-18 --reference
sha256sum "$out/raw/"*
```

원본은 `intelligence.md`, `intelligence.json`, `market.json`, `market.png`, `pattern.json`입니다. 폴더를 재사용하지 않습니다. 실패 응답에는 `.error.json`이 붙습니다. 원문 요청 시 줄바꿈·이스케이프·본문을 수정하지 않습니다.

단일 날짜·형식의 HTTP 응답만 필요하면 아래 예시를 사용합니다. 이 예시는 12월 19일 오후 4시 기준으로 18일의 과거 보관 본문을 요청합니다. reader는 서브셸에서만 설정합니다.

```bash
(
  set -a
  source "$rt/READER.env"
  set +a
  python3 -B - <<'PY'
from pathlib import Path
from tempfile import mkdtemp
from tools.agent_db import request
code, mime, data = request(18787, '/api/intelligence/read', query={
    'symbol':'010060', 'from':'2026-12-18', 'as_of':'2026-12-19T16:00:00+09:00',
    'origin':'reference', 'track':'historical', 'format':'markdown'})
print(code, mime, len(data))
if code != 200 or mime != 'text/markdown':
    raise SystemExit(1)
path = Path(mkdtemp(prefix='prism-raw-')) / 'intelligence.md'
path.write_bytes(data)
print(path)
PY
)
```

- `as_of`는 시간대가 포함된 시각입니다. 당일 본문은 `track=daily_detailed`, 과거 본문은 `historical`, 양쪽은 `both`입니다. 조회일 누락 문구는 보고 대상일과 구분합니다.
- 실제 판단 당시 입력을 확인할 때는 그 시각을 고정합니다. 2026-12-18 08:40 KST에 없던 19일 복원 자료는 404가 정상입니다. 사후 수집본으로 채우지 않습니다.
- 시장과 패턴에는 `origin=receipt`, `interval=1d`를 사용합니다. 시장은 `bars=120`, `indicators=SMA5,SMA20,SMA61,SMA121`로 요청합니다. 지표 준비 기간, 가격 기준일, 패턴 표본 수를 별도로 확인합니다. KIS 수신본과 거래일 달력은 별도 갱신이 필요하므로 최신 날짜와 원문 시각을 확인합니다.

## KIS 반영과 장애 대응

KIS는 별도로 승인된 계획과 일치하는 요청 파일이 있을 때만 업데이트합니다. 매일 거시·기업 갱신을 위해 이 절차를 실행하지 않습니다. 같은 요청의 상태부터 확인하고 승인된 요청을 바꾸지 않습니다.

```bash
# 기존 실행의 결과만 확인
run_id=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["run_id"])' "$rt/service-accepted.json")
"$db" status "$run_id"
```

별도로 반영할 때만 `"$db" update "$rt/request.json"`을 호출하고 반환된 run_id로 `"$db" status "$run_id"`를 실행합니다. 기존 요청은 중복을 방지하기 위해 같은 결과를 돌려줄 수 있습니다.

- 400은 날짜·형식·필드, 403은 역할·계획·기능 설정을 확인합니다. 404는 자료 유무와 기준 시각을 대조합니다. 409는 응답의 `error_code`에서 날짜·시간·중복 실행 여부를 확인합니다.
- 503·연결 끊김·시간 초과 시 먼저 상태 GET과 서비스 로그를 확인합니다. `$rt/local-feed/jobs`에 날짜별 macro·company의 .claim은 유료 요청 시도, .response는 응답, .json은 파싱 결과입니다. 파일을 지우거나 새 키로 우회하지 않습니다. 응답이 불명확하면 과금·저장 상태를 확인할 때까지 재호출하지 않습니다.
- 예약을 바꿀 때는 Windows 작업 스케줄러와 WSL 타이머·cron을 대조합니다. 같은 시각에 하나의 실행 경로만 유지합니다. Windows 트리거를 사용할 때는 PC가 켜져 있고 사용자가 로그인한 상태여야 합니다. 데이터와 키는 WSL 안에 둡니다.
- Codex는 한국어로 대상일, 실제 수집·확인 시각, 3개·4개 중 확인한 수, 누락 항목, 원문 위치, 다음 조치를 짧게 보고합니다. 휴장·미실행·실패·지연을 구분합니다.

## 별도 로컬 모의 판단과 상태 확인

수집 API는 주문이나 판단을 실행하지 않습니다. 별도 로컬 예약이 08:40에 08:35 검증 결과와 당일 두 ID를 대조한 뒤 OCI홀딩스의 포인트 B 모의 판단을 실행합니다. 실시간 주문 근거로 승격하지 않습니다. 한국 시간 08:50 전까지 검증한 계획만 저장합니다. 시스템이 절전 상태이거나 Windows에 로그인하지 않은 때는 예약을 놓칠 수 있습니다.

- 상태 화면은 WSL에서 실행되는 [로컬 장전 현황](http://127.0.0.1:18789/)입니다. 기계 조회는 GET /status.json입니다. 작업별 예약·시작·결과를 구분합니다. 오래된 호가를 당일 호가로 표시하지 않습니다.
- 실행 흐름은 Windows의 PRISM-WSL-Reference-collect, verify, decision 작업과 같은 역할의 WSL 사용자 서비스입니다. 수집은 refresh 서비스가 기존 로컬 POST를 이용합니다. 실제 수집 서비스인 collect를 중복 실행하지 않습니다. 확인은 verify, 판단은 decision입니다.
- `paper/status/YYYY-MM-DD/`의 collect·verify·decision 기록은 `status`가 `FAILED`이면 `reason`에 원인을 남깁니다. `missing`은 저장되지 않은 항목이며 `null`은 확인하지 못했다는 뜻입니다. `REFERENCE_PARTIAL`은 일부 항목 누락, `REFERENCE_MISSING`은 저장 자료 없음, `CHECK_STATUS`는 수집 서비스 실패, `OUTSIDE_WINDOW`는 시간 외 실행입니다. 기록이 없거나 `RUNNING`에 머문 경우도 완료가 아닙니다. collect의 `PARTIAL`은 매매에 필요하지 않은 GLOBAL 항목만 빠졌다는 뜻이며 종료 코드는 0입니다. 빠진 항목은 `missing`에 남습니다. verify의 `PARTIAL`과 `PRICE_ONLY`는 자료가 모두 확인된 상태가 아닙니다.
- 매일 새 Codex CLI 세션을 시작합니다. WSL에서 로그인된 계정으로 실행합니다. [Agentic Decision](http://127.0.0.1:8283/#/agentic-decision/010060) 상단의 판단 모델에서 모델과 추론 강도를 고르고 변경 저장을 누릅니다. 처음에는 Astra 6.3 · low를 사용하며 Luna 6으로 전환할 때는 max를 제안합니다. 외부 접속은 조회 전용입니다.
- 설정은 `~/.local/state/prism-watchlist/decision-model.json`에 보관합니다. OCI홀딩스·에스엘·삼성전자의 다음 장전 모의 판단과 새 로컬 A1 판단에 공통 적용합니다. 저장 자체로 모델을 호출하거나 주문을 보내지 않습니다. 시작한 세션·보관 기록과 고정된 과거 비교, 주문 계획 모델은 유지합니다. 설정 파일이 손상되면 판단 생성을 중단합니다.
- 모델 추론과 선택적 공개 웹 검색에는 외부 통신과 계정 사용량이 발생합니다. 모델에는 정제된 가격·거래량·거시 관측값·공개 요약·모의 잔고만 제공합니다. 인증 정보와 실제 계좌 자료를 전달하지 않습니다.
- 전일 연속매매 마지막 가격이 기준입니다. 저장된 분봉에서 빠진 완료 거래일만 KIS 시세 조회로 보충합니다. KIS 수신본 갱신 API의 고정 계획은 변경하지 않습니다. 목표 매도가의 기준은 모의 평단 또는 첫 지정가 체결 가정이며 실제 체결을 뜻하지 않습니다. 위험 신호와 판단 근거는 plan.json에 있습니다.
- 날짜별 파일은 `$rt/paper/status/YYYY-MM-DD/`와 `$rt/paper/sessions/YYYY-MM-DD/`에 있습니다. 오류나 중단 시 request.json·answer.json·plan.json 유무와 사용자 서비스 로그를 확인합니다. 폴더를 지워 호출을 반복하지 않습니다. 보고서에 비밀값·원본 프롬프트를 출력하지 않습니다.
- Windows에서 판단만 중단할 때는 `Disable-ScheduledTask -TaskName PRISM-WSL-Reference-decision`을 사용합니다. 다른 두 예약과 데이터는 그대로 유지됩니다.

### WSL 18787 OCI 일봉 및 달력 갱신

승인된 운영 버전에서만 별도 로컬 명령을 실행합니다. 서버의 과거 수신본 검증과 고정 해시 목록은 유지합니다. 이 명령은 파일이나 HTTP로 시세를 제출받지 않습니다. 대상은 `~/.local/state/prism-agent-db1/archive`입니다. 개인용 보관소, 관심종목 시세, 기업 자료와 분리합니다.

- `python -B -m tools.db1_close --day YYYY-MM-DD`는 최근 마감 두 거래일 중 지정한 하루만 확인합니다. 일봉이 없거나 당일 받은 일봉을 다음 날짜에 재확인할 때만 한투에 접속합니다. 010060 미수정 일봉과 정규장 마감 시각의 실제 체결을 대조합니다. 마감 후 15분 이전, 거래일 미확인, 원천 미제공, 가격 불일치, 종목 이벤트, 기존 격리 판본은 적재하지 않습니다. 시간외 종가를 정규장 종가로 쓰지 않습니다.
- `--apply` 없이 변경 후보가 있으면 일관성 백업과 격리 복원·재실행 시험까지 합니다. `--apply`를 붙이면 같은 검증 후 쓰기 잠금 안에서 전체 논리 내용이 일치할 때만 반영합니다. 수신 원문 두 건과 실제 시각을 보존합니다. 다음날 거래량 등이 다르면 새 판본을 추가합니다. 가격이 같아도 거래량이 다를 수 있습니다. 조회 시점에 아직 없던 자료를 소급 적용하지 않습니다.
- `tools/prism-db1-close.service`에 검증된 운영 경로를 `WorkingDirectory`로 지정하고 같은 이름의 타이머를 설치합니다. 운영 Python과 타이머 충돌을 먼저 확인합니다. 평일 07시 18분, 16시 12분, 17시 12분에 최근 두 마감일을 확인합니다. 타이머는 달력을 변경하지 않습니다. 각 날짜는 독립 트랜잭션입니다. 중단 시 재시도 전에 날짜별 로그, 수신본, `origin=receipt`의 120개 일봉과 누락 목록을 대조합니다.
- `python -B -m tools.db1_close --extend-calendar`는 관심종목 저장소의 한투 개장일 수신 이력과 판본을 읽기만 합니다. 기존 거래일과 검증된 연속 페이지, 특수 개장 시간을 대조합니다. 확인된 날짜까지만 연장하며 기존 자료와 승인 해시는 유지합니다. 기존 만료일 전에 새 수신 자료를 확인하고, 쓰기 작업이 없는 점검 시간에 `--extend-calendar --apply`를 한 번 실행합니다. EXTENDED이면 달력을 메모리에 올린 `prism-agent-db1`만 재기동하고 달력 판본과 기존 조회 결과를 대조합니다.
- 비공개 `close-backups/`의 백업과 시험 사본은 자동 삭제하지 않습니다. 공간을 확인합니다. 장애 시 기존 DB나 WAL을 덮어쓰지 않고 별도 위치에 복원하여 검증한 뒤 전환합니다.
