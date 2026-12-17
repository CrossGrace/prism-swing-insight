# 독립 DAILY 단발 수집과 DB 인수 검사

기존 앱 수집기와 별도로 실행합니다. 기존 앱 저장소, 대시보드, 주문 모듈을 사용하지 않습니다.
읽기 서비스에는 공급사 키가 필요 없습니다. 서비스나 타이머를 설치하지 않습니다.

## 격리 시험

리포 루트와 전용 Python 3.12 환경에서 실행합니다. 아래 시험은 임시 DB와 공급사 예제 응답만 사용합니다.

```sh
umask 077
PYTEST_DISABLE_PLUGIN_AUTOLOAD=1 timeout 60s python3 -B -m pytest -q -p no:cacheprovider --confcutdir=mi_service mi_service/tests
work=$(mktemp -d)
python3 -B -m mi_service --root "$work/db" init
python3 -B -c 'import json; from mi_service.tests.test_collect import sample; print(json.dumps(sample()))' > "$work/input.json"
python3 -B -m mi_service --root "$work/db" collect --fixture "$work/input.json" --max-requests 11 --budget 29 --agent-units 10
python3 -B -m mi_service --root "$work/db" serve --port 0
```

예제 생성에는 pytest가 필요합니다. fixture 파일은 1 MiB 이하 JSON이며 at, sessions, responses를 받습니다.
응답 키는 FRED 지표명 9개와 GLOBAL, KR.010060입니다. HTTP 상태 정수 또는 timeout 문자열로 실패를 재현합니다.
archive는 fixture를 거부합니다. fixture 시계는 영수증과 수신 시각을 재현하며 inserted는 실제 DB 삽입 시각입니다.

다른 터미널에서 출력된 임시 포트의 127.0.0.1에 GET만 보냅니다.
예제 조회에는 아래 기준 시각을 붙입니다. 실제 수집 당일에는 asOf를 생략합니다.

- `/v1/status?asOf=2025-12-17T00:01:00Z`의 daily.status가 complete인지 확인합니다.
- `/v1/receipts?limit=100`에서 daily.v1의 running 1건, claimed 11건, 요청별 complete 11건, pair complete 1건을 확인합니다.
- `/v1/today?entity=KR.010060&asOf=2025-12-17T00:01:00Z`에서 DAILY market GLOBAL과 stock KR.010060 각 1건, summary 2건의 vintage가 같고 issues가 비어 있어야 합니다.
- `/v1/chart?entity=FRED.DGS10`에서 관측일과 수신 시각을 비교합니다. 같은 collect 명령을 반복하면 requests가 0이고 행과 영수증 수가 그대로여야 합니다.
- Ctrl-C로 종료합니다. 임시 사본만 폐기합니다.

## 실제 검증 전 준비

실호출 승인을 받은 뒤에만 새 전용 디렉터리에서 다음 형식을 사용합니다.
승인 전에는 실행하지 않습니다. 기존 공유 DB 경로를 사용하지 않습니다.

```sh
umask 077
work=$(mktemp -d)
python3 -B -m mi_service --root "$work/archive" init --lane archive
timeout 360s python3 -B -m mi_service --root "$work/archive" collect --live \
  --max-requests "$REQUEST_CAP" --budget "$UNIT_CAP" --agent-units "$AGENT_UNITS"
```

- requirements.txt에 고정된 pandas-market-calendars와 tools/market_intelligence_calendar.py가 필요합니다. 같은 Python으로 XKRX 개장과 NYSE 직전 폐장, 휴장 및 시스템 시계를 확인합니다. 달력 호출은 최대 20초입니다.
- 전용 실행 환경으로만 FRED_API_KEY와 PERPLEXITY_API_KEY를 주입합니다. 파일 자동 탐색, 키 출력, 쿼리 기록을 하지 않습니다. HTTPS 인증서, FRED series/observations 9종 권한과 Perplexity /v1/agent의 web_search, JSON schema, 응답 내 숫자 출처 ID·날짜 지원, 잔여 한도와 요금을 확인합니다. Search 단독 권한으로 확인할 수 없습니다.
- 1회는 순차 FRED 9회와 Agent 2회입니다. 한국 날짜 기준 DB 전체 claimed 수와 정수 단위를 먼저 차감합니다. FRED는 건당 1, Agent는 승인된 보수적 AGENT_UNITS를 씁니다. 최소 예산은 9 + 2 × AGENT_UNITS입니다. 과금 상한은 공급사에서도 제한해야 합니다. 요청별 15초와 90초, 최대 256 KiB입니다. HTTP 리디렉션을 따르지 않습니다.
- 이 명령은 08:50 일일 보고서만 생성합니다. 08:00 봉인 자료, OpenDART 직접 수집, 시간별 OpenAI 요약, OCI 가격·분봉 및 별도 지수 수집은 포함하지 않습니다.

## 판정과 복구

KST 거래일 08:50부터 개장과 09:00 중 이른 시각 전까지 한 번 실행할 수 있습니다.
달력 실패는 unknown, 휴장·시각 전은 not_due, 시간 경과는 missing입니다.
status.daily의 no_run은 해당 날짜에 이 경로의 pair 영수증이 없다는 뜻입니다.
due_state는 보고서 작성 예정 기준입니다. 개별 통계 발표 여부는 추정하지 않습니다.
기존 발표·사후 파일 입력 계약은 [DELIVERY.md](DELIVERY.md)를 따릅니다.

FRED는 미국 종가 계열은 직전 미국 거래일, 나머지는 전날까지 최근 25개 중 유효한 최신 값을 선택합니다.
기준일, realtime_start, 수신 시각을 구분합니다. 발표 시각이 없으면 null입니다.
종가 계열이 직전 거래일과 다르거나 월간 65일, 기타 7일을 넘기면 stale을 표시합니다.
검색 출처는 HTTPS, 날짜와 제목이 필요하며 쿼리와 조각 식별자는 거부합니다.
시각이 없는 기사 날짜는 UTC 일말까지 보류합니다. 직접 수신한 FRED의 기준일은 발표 시각이 아닙니다.
일자 정밀도에 별도 제약이 있는 소비자에서는 장전 사용 가능 여부를 따로 검증합니다.

미완성 응답은 보고서로 공개하지 않습니다. 완료한 요청의 검증 결과를 daily_attempt_v1에 캐시합니다.
스키마 v1에 추가하는 이 표의 본문은 API로 공개하지 않습니다. receipts의 attempt에는 일정, 응답 시각,
HTTP 코드, 수신한 정상 HTTP 본문과 달력의 SHA-256이 있습니다. 공급사 오류 본문은 저장하지 않습니다.
두 보고서와 두 요약, 지표 9개 및 완료 영수증을 한 트랜잭션에 기록합니다.
기존 DAILY가 있으면 blocked로 중단합니다. archive 장전 합성 보고서는 reconstructed,
과거 지표는 late이며 pit는 항상 false입니다. 당시 판단 증거가 아닙니다.

complete와 not_due만 종료 코드 0입니다. 오류 원인과 예산을 확인한 뒤 --retry로 실패 항목만 재요청합니다.
claimed만 남은 전송은 --retry도 차단합니다. 공급사 기록과 대조하기 전 강제 재전송하지 않습니다.
마감 후에는 --late가 필요합니다. 과거일은 --day YYYY-MM-DD와 --late를 함께 사용합니다.
이후 수신 자료에는 실제 가용 시각과 late를 유지합니다. 자동 재시도나 이력 덮어쓰기는 없습니다.
운영 전환 전 backup 명령으로 새 디렉터리에 복사하고 읽기 검사를 합니다.
되돌릴 때는 새 writer를 중단하고 검증한 기존 코드와 백업 사본을 별도 경로에서 엽니다.
기존 DB를 덮어쓰지 않습니다. WSL 절전·종료 중 실행은 보장하지 않습니다.
