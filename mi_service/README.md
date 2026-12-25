# 독립 Market Intelligence 서비스 v1

Python 3.12와 Linux 표준 라이브러리만 사용합니다. 앱 경로·환경 파일·계좌·거래 모듈을 읽지 않습니다. HTTP 서버와 일괄 갱신은 각각 독립 프로세스입니다. 서비스 계정이 관리하는 로컬 Linux 파일시스템에만 DB를 두고, 두 앱 서버에는 루프백 주소만 전달합니다. Windows 절전·종료·WSL 재시작 동안 실행을 보장하지 않습니다.

## 격리 실행과 복구

저장소 루트에서 아래 명령을 실행합니다. 새 디렉터리만 초기화합니다. 예시는 모의 전용입니다.

```bash
umask 077
work=$(mktemp -d)
python3 -B -m mi_service --root "$work/db" init
python3 -B -m mi_service --root "$work/db" serve --port 0
```

출력 JSON의 port를 같은 호스트에서 사용합니다. Ctrl-C로 종료하고 같은 root에서 serve를 다시 실행합니다. init은 반복하지 않습니다. 다른 터미널에서 같은 work 값을 사용하면 실행 중에도 아래 명령으로 백업할 수 있습니다.

```bash
python3 -B -m mi_service --root "$work/db" backup "$work/snapshot"
python3 -B -m mi_service --root "$work/snapshot" serve --port 0
```

SQLite 온라인 백업 후 integrity_check를 확인합니다. 복구 시험은 새 포트에서 상태·최근 영수증·대표 이력을 원본과 대조합니다. 실제 복구 시에는 독립 writer와 API를 중단하고 백업에서 다시 새 디렉터리로 backup한 뒤 두 프로세스의 root를 함께 교체합니다. 기존 root 및 WAL을 보존합니다. 문제가 있으면 두 프로세스를 멈추고 이전 코드와 이전 root로 되돌립니다. WAL 파일을 개별 복사하거나 삭제하지 않습니다. 실수로 중단된 요청은 아래 영수증 규칙을 따릅니다.

API 버전과 SQLite user_version은 독립입니다. 새 DB와 기존 저장소는 계속 `user_version=1`입니다. 첫 성공 collector ingest가 writer transaction 안에서만 append 전용 `indicator_materializations` 테이블·인덱스·불변 트리거를 `IF NOT EXISTS`로 만들고 candle과 지표를 함께 commit합니다. canonical 테이블, `records` view, application_id, user_version은 바꾸지 않습니다. v1 reader/writer는 기존 버전 검사를 그대로 통과하고 canonical 테이블만 사용하므로 추가 테이블을 무시합니다. 구 writer가 새 candle을 append하면 현재 reader의 watermark가 어긋나 cache miss가 되고 canonical bars에서 다시 계산합니다. 기존 v2 등 미지원 저장소는 그대로 거부하며 자동 downgrade나 migration을 하지 않습니다.

## 저장 계약

물리 DB 하나에서 market(거시), sector(업종·테마), stock(기업), summary(일별 요약), series(차트), receipts(요청·가져오기)를 분리합니다. 한 트랜잭션에서 모든 표를 같은 시점으로 읽으며, 거시 자료를 종목마다 복사하지 않습니다. 전용 디렉터리는 0700입니다. writer는 비차단 flock 하나, SQLite 잠금 대기는 350ms입니다. HTTP는 연결마다 mode=ro와 query_only를 사용합니다.

- 기본 fixture와 별도 archive는 서로 다른 root입니다. archive는 별도 검증 후에만 init --lane archive로 만들며 import --archive만 허용합니다. fixture-update는 archive에 쓸 수 없습니다. 무표식 자료의 생산자를 자동 판별할 수 없으므로 신뢰가 확인된 내보내기만 수동으로 취급합니다. Stage·Prod DB 또는 시뮬레이션 결과를 입력하지 않습니다.
- entity는 GLOBAL, KR.010060, SECTOR.<id>, THEME.<id>, FRED.NASDAQCOM 등입니다. day는 자료 기준일이며 slot은 daily, 지표 ID, 1d, 1m:HHMM00입니다. id는 종류·키·품질·내용의 SHA-256입니다. 동일 키(entity,day,slot,source,vintage,origin)에 다른 내용을 쓰면 충돌합니다. 변경본은 새 vintage로 추가합니다.
- captured는 수집 시각, available은 조회 가능한 최초 시각, inserted는 이 DB의 저장 시각입니다. 시간대가 있는 입력을 UTC로 정규화합니다. DAILY의 하위 자료 시각도 합산하며 날짜만 있는 출처는 보수적으로 해당 UTC 일말까지 기다립니다. 과거 조회는 자료의 공개 시각 기준입니다. 당시 로컬 DB 존재나 실제 판단을 입증하지 않습니다.
- DAILY의 observationDate는 보고일을 넘을 수 없습니다. observedAt이 있으면 관측일보다 이른 서울 날짜를 거부하고 실제 관측·수집·공개 중 가장 늦은 시각을 적용합니다. 날짜만 있는 FRED vintage는 해당 UTC 일말까지 공개를 보류합니다. 분봉은 서울 시각의 해당 슬롯보다 일찍 수집할 수 없습니다.
- 하위 출처에 복원 표시가 있으면 합본도 복원으로 표시합니다. 차트의 개별 지표는 각자 출처를 따릅니다. 오류·결측 행은 이력에 남기고 정상 차트와 지난 요약을 대체하지 않습니다.
- #83의 DAILY와 봉인된 장전 자료를 구분합니다. intake·snapshot·packet·receipt·관측 표시가 있는 가져오기는 거부합니다. 원래 장전 실행·완료·읽기 증거는 이관하거나 발급하지 않습니다. pit은 항상 false입니다. 일반 preopen과 복원 자료는 reconstructed, 사후 자료는 late입니다. observed는 당일 직접 수신 분류이며 장전 판단 증명이 아닙니다. fixture는 시험 전용입니다.
- quality는 complete, partial, missing, error입니다. 누락된 값과 빈 목록을 0으로 채우지 않습니다. 차트는 같은 시점에서 observed, late, reconstructed 순으로 선택하고 같은 등급에서 최신 공개본을 선택합니다. 이력은 모든 버전을 보존합니다. 공급자 분류가 다른 자료는 출처별로 표시합니다.

## 입력과 점진 갱신

`python3 -B -m mi_service --root "$work/db" import "$work/input.json"`으로 8MiB 이하 JSON을 원자적으로 읽습니다. 다음은 서로 다른 두 입력 형식입니다. 수치는 형식 검증용 모의 값입니다.

```json
{"ticker":"010060","version":1,"sessions":[["2026-01-05",[["090000",2,3,1,2,10]]]]}
```

sessions는 서울 시간, 시가·고가·저가·종가·거래량 순서입니다. 최초 수신 시각이 없으므로 가져온 시각부터 공개합니다. 분봉을 합쳐 일봉을 다시 만들고 최초·최종 분과 개수를 남깁니다. 거래 달력과 대조하지 않은 합산 일봉은 항상 partial입니다. 공급사 공식 일봉은 별도 1d 입력입니다.

```json
[
  {"ticker":"010060","report_date":"2026-01-05","collected_at":"2026-01-05T10:00:00+09:00","phase":"late","sections":[{"summary":"시험 자료입니다.","sources":[{"url":"https://example.org/"}]}]},
  {"report_date":"2026-01-05","captured_at":"2026-01-05T10:00:00+09:00","phase":"reconstructed","indicators":[{"id":"NASDAQCOM","source":"FRED","value":1,"observationDate":"2026-01-02"}],"executive_summary":{"items":[{"text":"시험 자료입니다."}]}}
]
```

같은 파일의 중복 JSON 키, 중복 거래일, 한 보고서 안의 중복 지표 ID, 같은 회차의 중복 작업은 거부합니다. 별도 회차에서 같은 자료를 다시 가져올 때는 최초 저장본을 유지합니다. 모의 응답의 작업·상태 코드·본문 형식은 예약 전에 검사합니다. 요청 이후 공급자 본문 검증이 실패하면 해당 작업에 오류 영수증을 남깁니다.

DAILY의 sections와 executive_summary를 버전별로 보관합니다. 숫자만 있는 행으로 요약을 지우지 않습니다. 새 AI 요약을 생성하지 않습니다.

`python3 -B -m mi_service --root "$work/db" fixture-update "$work/pass.json"`의 입력 예시는 아래와 같습니다.

```json
{"max_requests":2,"budget":2,"costs":{"fred":1,"ohlcv":1},"items":[
  {"job":{"source":"fred","target":"NASDAQCOM","date":"2026-01-05"},"code":200,"body":{"count":1,"observations":[{"date":"2026-01-05","realtime_start":"2026-01-06","value":"1"}]}},
  {"job":{"source":"ohlcv","target":"KR.010060","date":"2026-01-05","slot":"1d"},"code":200,"body":{"entity":"KR.010060","day":"2026-01-05","slot":"1d","provider":"demo","price_basis":"unadjusted","ohlcv":[2,3,1,2,10]}}
]}
```

## WS0013 조회 계약

두 앱의 서버에서만 `http://127.0.0.1:<port>`에 GET합니다. Host는 주소·포트와 일치해야 합니다. Origin, 요청 본문, 중복·미지원 매개변수는 거부합니다. 브라우저에 직접 공개하지 않습니다. 로컬 사용자 인증은 제공하지 않으므로 신뢰된 단일 호스트에 한정합니다. 동시 연결 8개, 소켓 대기 4초, 경로 2048자, 매개변수 10개까지입니다. 400은 요청 오류, 404는 미지원 경로, 405는 쓰기 등 미지원 메서드, 503은 저장소 오류입니다.

```text
/v1/status
/v1/receipts?limit=20
/v1/history?kind=summary&entity=GLOBAL
/v1/history?kind=stock&entity=KR.010060&from=2026-01-01&to=2026-01-06
/v1/chart?entity=KR.010060&interval=1m&limit=100
/v1/chart?entity=FRED.NASDAQCOM&interval=1d
/v1/indicators?entity=KR.010060&source=ohlcv&provider=KIS&origin=late&priceBasis=unadjusted
/v1/today?entity=KR.010060&asOf=2026-01-06T00%3A00%3A00Z
```

공통 응답은 api, schema, lane, asOf, date(서울), pit과 아래 결과를 포함합니다. asOf를 생략하면 현재 시각이며 미래는 거부합니다. 모든 목록은 최신순입니다. 한도는 기본 30개, 최대 100개이며 offset은 0부터입니다. 다음 요청에 같은 asOf를 사용합니다. 후속 가져오기로 과거 자료가 추가되면 첫 페이지부터 다시 읽습니다.

- status의 coverage는 출처·종류·품질·간격별 최근 100개 그룹의 first, last, days, lastCapture, lastAvailable, ageSeconds입니다. lastReceipt는 없으면 null입니다. 기간 내 거래일 완전성을 의미하지 않습니다.
- history와 chart 및 receipts는 items와 itemsNext를 반환합니다. 다음 offset이 없으면 null입니다. history의 kind는 위 다섯 자료 표입니다. chart는 날짜 범위와 1m 또는 1d를 받습니다. payload의 OHLCV 또는 value와 source, provider(있을 때), captured, available, vintage, quality를 함께 표시합니다. 출처 텍스트는 신뢰하지 말고 이스케이프합니다.
- today의 previous는 기준일 이전 GLOBAL과 요청 종목의 유효 요약이고 current는 기준일 시장·업종·종목·요약입니다. previousNext는 offset에, currentNext는 currentOffset에 넣습니다. current는 페이지당 100개입니다. issues는 기준일 미완료 요청 최근 30건입니다. 상세 이력은 receipts를 사용합니다. 빈 배열은 자료 없음입니다. 연결 실패 시 앱이 직접 수집하거나 DB로 우회하지 않습니다. 운영 소비자는 fixture 응답을 거부해야 합니다.

## WS0014 검증 경계

예약·설치·기본 호출은 비활성입니다. 외부 자료 수집은 별도 opt-in 실행기로 한정합니다. 일정과 키는 앱과 분리하고, 실제 KIS 호출도 아래 WS0017 전용 실행 플래그 두 개를 함께 주지 않으면 시작하지 않습니다.

- 기존 tools/market_intelligence_capture.mjs 및 tools/collect_market_intelligence_macro.mjs의 Perplexity Search, OpenDART 목록, FRED 관측값 계약을 사용합니다. 검색 링크는 열지 않습니다. DART 013은 정상 빈 목록이며 다중 페이지는 불완전으로 거부합니다. FRED 9개 지표 중 Nasdaq Composite는 NASDAQCOM입니다. 미확인 국내 지수 기호·분봉 공급사·HTML 가격 추정은 제외했습니다. ohlcv는 검증된 로컬 전달 형식만 받습니다.
- HTTPS 어댑터는 고정 호스트, 리디렉션 없음, 소켓 제한 10초, 최대 256KiB입니다. 실제 실행기에서는 전체 실행 시간도 제한해야 합니다. 비용은 설정한 보수적 정수 단위이며 실제 청구액을 입증하지 않습니다. 한국 날짜 기준 DB 전체의 요청 수와 예산을 호출 전 예약합니다. 오류에도 예약량을 돌려주지 않습니다.
- claimed만 남으면 전송 여부가 불명확하므로 자동 재요청하지 않습니다. 공급자 영수증과 원본을 대조합니다. complete는 종료, blocked는 한도 확인 후 재검토, missing과 error는 원인 확인 후 retry=true인 경우만 재시도합니다. quota, auth, timeout, transport, upstream은 해당 회차를 중단합니다. 상태·사유만 보관합니다. 실제 비용·키 관리·시각·장 운영일·절전 후 재개·동일 슬롯 중복 예약을 검증할 때까지 스케줄을 등록하지 않습니다.

## WS0017 KIS OHLCV 수집기 (opt-in, 미활성)

`python -B -m mi_service kis-collect`는 실행하지 않으면 KIS 인증·네트워크를 초기화하지 않습니다. 실제 호출에는 기존 `KisSource` 읽기 어댑터를 재사용합니다. 쓰기 전용 MI `archive` 루트와 다음 두 플래그가 모두 필요합니다. 자동 실행기/서비스를 설치하거나 활성화하지 않습니다.

```bash
python3 -B -m mi_service --root "$private_mi_archive" kis-collect \
  --calendar "$verified_krx_sessions.json" \
  --enable-kis-read --confirm-private-archive-write \
  --lookback-days 240 --repeat-seconds 300 --max-runs 8
```

루트는 개인 소유 권한 0700의 로컬 `archive` DB여야 합니다. 공유·운영·Stage DB를 지정하지 않습니다. 반복 모드는 간격 30–3,600초, 최대 8회, 24시간 이하의 명시적 유한 실행뿐입니다. KIS 기존 클라이언트는 endpoint window를 최대 4회로 제한하고 내부 0.5/1초 rate-limit 재시도를 사용합니다. 전체 세 종목·지수 일봉 최대 12 window, OCI 분봉 최대 4회로 한 cycle의 endpoint window는 최대 16회입니다. 각 cycle의 응답을 모두 정규화한 뒤 단일 SQLite 쓰기 트랜잭션에서 append합니다. 중간 검증/쓰기 실패는 해당 cycle 전체를 rollback합니다.

수집기는 OCI `KR.010060`과 KOSPI/KOSDAQ 지수의 **일봉**, OCI의 **분봉만** 요청합니다. 일봉은 OCI 원주가(`unadjusted`), 지수는 `index_reported`로 출처·basis를 고정합니다. KIS 날짜 구간 응답은 세션 단위로 빠진 날을 `missingSessions`에 보고하며, 누락 row를 만들거나 거래일을 계산으로 채우지 않습니다. 최신 저장 세션 전 3개 거래 세션을 겹쳐 다시 읽습니다. 변경 OHLCV는 새 immutable `vintage`, 같은 내용 재가져오기는 같은 row ID가 되어 중복 적재하지 않습니다. 장중 OCI 분봉은 당일 전용 `FHKST03010200`을 쓰고, `HHMMSS`를 현재 KST의 직전 완료 분 이하로 제한하며 응답 `output2` 첫 행은 거래량 재사용 가능성 때문에 통째로 제외합니다. 응답 일자가 요청 거래일과 정확히 맞고 cutoff 이하인 행만 저장합니다. 장 종료 후·과거 OCI 분봉은 날짜 지정 `FHKST03010230`으로 별도 조회하며 허봉 매개변수를 `N`으로 명시합니다. 이 설정의 공식 enum은 API Portal에서 검증하지 못해 live compatibility가 남아 있습니다. 두 분봉 경로 모두 KIS 원 시각 라벨을 보존하고 `partial` 및 `time_label_semantics=provider_label_unverified`로만 저장합니다. 실제 거래 공백과 원천 누락을 구분할 근거가 없으므로 분봉 빈 시각을 gap으로 단정하지 않습니다. KOSPI/KOSDAQ 분봉은 요청하지 않습니다.

`--calendar` JSON은 `source`(KRX 식별), `revision`, `coverage.from/to`, 거래일마다 연속된 정수 `sequence`, 정확한 `open`/`close`를 담아야 합니다. 날짜 범위가 오늘까지 닿지 않거나 특별장 close가 빠지면 KIS 요청 전 거부합니다. 주중 여부나 15:30을 추정하지 않습니다. 저장소의 [`tools/krx_sessions_2026.mjs`](../tools/krx_sessions_2026.mjs)는 2026-12-16까지만 유효하므로 2026-12-17부터는 새 공식 달력을 제공하기 전 실행할 수 없습니다. 달력은 현재 자동 갱신되지 않습니다.

현재 날짜 일봉은 KIS source-finality 필드를 증명하지 못하므로 무조건 `partial`이며 `daily_finality=provisional|uncertified`입니다. 확정된 당일 지표로 쓰지 않고 다음 날에도 그 provisional row 자체는 지표 입력에서 제외합니다. KIS 역사 일봉을 이후 재수신하면 capture/availability가 그 시각부터 유효한 별도 역사 row가 됩니다. 분봉은 모두 partial입니다. 각 수집값의 `captured`/`available`은 adapter 응답을 받은 로컬 시각입니다. API 조회는 수집 네트워크를 호출하지 않습니다. 성공한 candle ingest transaction 안에서 기본 설정 지표를 canonical 일봉으로 계산해 immutable `indicator_materializations`에 append합니다. 요청 시 reader는 source/provider/origin/basis, 지표 버전, 기본 설정 hash, cutoff에 보이는 모든 candle ID·품질·시각·세션의 `input_watermark`, 그리고 materialization 시각이 맞는 항목만 사용합니다. 하나라도 없거나 다르면 기존 계산 경로로 처리합니다. cache table이 없는 기존 v1 archive와 사용자 지정 MA도 항상 계산 fallback입니다. 같은 입력 반복은 중복 행을 만들지 않고, 오래된 candle 정정은 새 watermark와 새 materialization을 추가하므로 이전 as-of 계산을 덮어쓰지 않습니다.

이 세션에서는 live KIS 호출과 서비스 등록을 하지 않았습니다. CLI는 로컬 calendar coverage가 오늘까지 갱신되지 않으면 요청 전에 중지합니다. 실제 화면/실 KIS 응답/loopback endpoint는 별도 확인 사항입니다.

## 검증

```bash
(ulimit -v 393216; PYTEST_DISABLE_PLUGIN_AUTOLOAD=1 timeout 30s python3 -m pytest -q --confcutdir=mi_service mi_service/tests)
```

실제 루프백 검사는 임시 디렉터리와 자동 배정 포트로 CLI를 시작하고 두 독립 연결과 쓰기 거부, 강제 종료·재시작, 백업을 확인합니다. 소켓이 금지된 환경에서만 `-k 'not real_cli'`로 나머지를 분리합니다. 처리기 시험은 실제 TCP 검증을 대체하지 않습니다. 배포, 공급자 실응답, 첫 정기 실행, 장전 판단 증거는 별도 검증 대상입니다.

### Daily technical indicators (read-only)

`GET /v1/indicators?entity=KR.010060&source=ohlcv&provider=KIS&origin=late&priceBasis=unadjusted`
returns the latest page of daily bars and their indicators. `asOf`, `from`, `to`,
`limit`, and `offset` bound the result. OCI, KOSPI and KOSDAQ are separate
series; index requests use `INDEX.KOSPI` or `INDEX.KOSDAQ` and
`priceBasis=index_reported`. Past sessions require the stored row's actual
`available` time to be no later than `asOf`. A cutoff-day row additionally
requires a complete bar, source-attested KIS finality, a verified exchange
calendar close timestamp, and capture no earlier than that close. No generic
15:30 close is assumed. The current `KisSource.price_history` adapter does not
provide this finality contract, so its same-day bars remain excluded until a
documented upstream attestation is mapped.

- Provider fields: OHLC and reported volume (null if missing). No technical
  indicator quote endpoint with equivalent parameters was identified in the
  public KIS documentation; the KIS strategy toolkit calculates its own
  indicators from price history.
- Calculated at read: SMA (default 5/20/60/120; optionally
  `maPeriods=5,20,61,121`), Ichimoku (9/26/52, 26-session plotting shift),
  MACD (12/26/9), and Wilder RSI (14; 9-point SMA signal).
- Input contract: normalized stored `ohlcv` record with matching provider,
  price basis, and origin. Technical calculations additionally need
  `session.calendar_source`, `calendar_revision`, `calendar_quality=complete`,
  and the consecutive `sequence` for that exchange calendar. Legacy rows
  remain readable through the chart route but cannot be silently promoted
  or stitched to another source. No matching data, unverified calendars or
  inadequate warm-up stay missing; no missing value is replaced with zero.
- Same-day finality contract: `daily_finality` carries version, `status=final`,
  `attested_by=KIS`, source field/value and response revision, plus the exact
  normalized `bar_payload_revision`, exchange session close, and calendar
  source/revision. The payload revision is recomputed from the selected KIS
  bar and must match. The close must match complete session-calendar metadata;
  `captured >= close` and `available >= captured` are enforced. Provisional,
  uncertified, partial, malformed or unattested rows are omitted for the cutoff
  day. Historical rows keep their existing as-of availability behavior.
- Leading spans expose their source date and the 26-session displacement
  separately (no invented future trading date). The response is for
  retrospective charts; it does not certify eligibility for blind tests.
  This change does not deploy a collector or alter Stage/Prod data.
