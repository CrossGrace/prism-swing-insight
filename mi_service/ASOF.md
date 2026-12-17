# 독립 MI 날짜·시각 조회 (DB Agent 및 WS0002)

기존 읽기 프로세스 한 개에 GET 경로를 추가합니다. 별도 포트나 쓰기 API는 필요 없습니다.
WS0012 수집 후보 `2f27d6cde2c1924ca0ca9ec37f28564e5d07f9c1`의 저장 계약을 소비합니다.
기존 WS0002의 `/v1/today`와 `/v1/chart` 호출은 그대로 둡니다. 새 결과는 과거 자료 열람용입니다.
판단·주문 입력이나 장전 봉인 증거로 쓰지 않습니다.

## 로컬 확인

아래 예시는 새 임시 시험 DB만 사용합니다. 인수 시에는 이미 준비된 전용 0700 디렉터리를
`--root`에 지정해 serve만 실행합니다. 마이그레이션과 지표 계산은 하지 않습니다.

```bash
umask 077
work=$(mktemp -d)
python3 -B -m mi_service --root "$work/db" init
python3 -B -m mi_service --root "$work/db" serve --port 0
```

첫 출력의 port를 사용합니다. Host는 정확히 127.0.0.1과 포트입니다. Origin과 요청 본문은 보내지 않습니다.

```http
GET /v1/asof?entity=KR.010060&date=2026-12-17&asOf=2026-12-16T23:50:01Z&from=2026-12-01&interval=1d&limit=30 HTTP/1.1
Host: 127.0.0.1:18784
```

예시 시각은 서울 12월 17일 08시 50분 01초입니다. 포트 18784는 형식 예시입니다.
`date`는 서울 기준 자료 날짜이며 개장 여부를 추정하지 않습니다. 필수 `asOf`는 초 단위 ISO 시각에
Z 또는 시간대 오프셋을 넣습니다. 양수 부호는 %2B로 인코딩합니다. 소수점 6자리까지 허용합니다.
필수 `entity`는 종목 또는 시계열 키입니다. FRED.DGS10 등으로 바꿔 해당 차트를 조회할 수 있습니다.
미래·날짜 불일치·잘못된 범위·중복 또는 미지원 키는 400, 쓰기 메서드는 405입니다.

빈 시험 DB 응답의 주요 필드입니다.

```json
{"api":1,"schema":1,"lane":"fixture","zone":"Asia/Seoul","date":"2026-12-17",
 "asOf":"2026-12-16T23:50:01.000000+00:00","pit":false,"evidence":"retrospective_only",
 "status":"empty","dailyStatus":"no_run","raw":[],"brief":[],"previous":[],"chart":[],"indicator":[],
 "rawNext":null,"chartNext":null,"indicatorNext":null,"previousTruncated":false,
 "components":{"raw":"missing_at_cutoff","brief":"missing_at_cutoff","previous":"missing_at_cutoff",
 "chart":"missing_at_cutoff","indicator":"not_installed"}}
```

## 결과와 페이지

- `raw`는 해당 날짜 market 전체, sector 전체, 요청 종목 stock 순입니다. 종류별 상태는 `rawKinds`에 있습니다.
  출처·슬롯별로 조회 가능한 최신 개정본을 반환합니다. 정규화한 공개 입력만 허용합니다.
  요청 정보, 시도 원문, 비공개 필드, 인증 정보나 쿼리가 붙은 주소는 전달하지 않습니다.
- `brief`는 GLOBAL과 요청 종목별 당일 최신 저장 요약입니다. `previous`는 같은 대상의 전날까지
  최신 일별 요약 중 마지막 `previousLimit`건을 날짜·대상 순으로 돌려줍니다. 기본 30건, 최대 100건입니다.
  잘리면 `previousTruncated`가 true입니다. 종목 요약이 없을 때 다른 날의 요약을 대신 넣지 않습니다.
- `chart`는 `interval=1d` 또는 `1m`입니다. `from`은 포함하며 기본은 29일 전입니다.
  분봉은 최대 30일 전, 일봉은 3660일 전부터 허용합니다. 출처·공급자·origin·가격 기준별로 분리합니다.
  `priceBasis`는 raw, adjusted, unknown입니다. 기준 미상은 원주가로 간주하지 않습니다.
- `indicator`는 같은 기간에 저장한 WS0017 일별 지표 행입니다. 분봉 요청에서도 일별입니다.
  출처·origin·버전·설정 해시·지표별로 최신 저장본을 읽습니다. `t`는 계산 기록 시각이며
  `source_revision`은 입력 개정본 해시입니다. 실제 커밋 시각과 의존 봉 목록은 제공되지 않습니다.
  대상 일봉이 없거나 계산 후에야 확인되는 경우 제외합니다. 단일 공급자·가격 기준을 확인할 수 없으면
  unknown입니다. 준비 중인 값은 null로 유지하며 미래 표시일은 제외합니다. 표가 없으면 not_installed입니다.
- `limit`은 각 목록별 1~100건이며 기본 30입니다. `rawNext`, `chartNext`, `indicatorNext`의 숫자를
  각각 `rawOffset`, `chartOffset`, `indicatorOffset`으로 전달합니다. null이면 끝입니다.
  나머지 요청 조건을 고정합니다. 시간 오름차순이며 동률은 식별자로 정렬합니다. 개정본 선택은
  공개·수집·삽입 시각·id 내림차순입니다. 지표는 t를 우선합니다. 오프셋은 0~30000입니다.
- 상태 empty는 자료 없음, partial은 일부 구성 누락, ok는 구성 존재를 뜻합니다. 품질과 준비 여부는
  각 행의 quality, ready, readiness에서 확인합니다. missing_at_cutoff는 당시 확인할 수 없다는 뜻입니다.
  `dailyStatus`는 당일 daily.v1 pair 영수증 상태입니다. no_run은 해당 시각까지 실행 근거 없음,
  not_due는 예정 전·휴장, unverified는 완료 입력 검증 불가입니다. 개별 자료 상태와 구분합니다.

## 시간과 한계

한 요청은 SQLite mode=ro, query_only, 단일 읽기 트랜잭션을 사용합니다. v1과 지표 표가 있는 v2를
읽습니다. v1 쓰기 프로세스의 v2 접근은 계속 거부합니다. 운영 DB를 변경하지 않습니다.

- captured, available, inserted, 해당 완료 영수증과 수신 시각, 하위 관측·발표·창 종료 시각이
  모두 기준 시각 이하인 행만 선택합니다. 분봉은 슬롯 시작 1분 후, 분봉 합산은 마지막 분 종료 후,
  종료 시각을 모르는 일반 가격 일봉은 서울 날짜가 끝날 때까지 보류합니다.
- 날짜만 있는 외부 공개 자료는 UTC 일말까지 기다립니다. 직접 수신한 WS0012 FRED의 observationDate와
  realtime_start는 기준일과 개정일입니다. 입력과 수신 시각으로 재확인한 개정본에만 실제 수신 시각을
  적용합니다. 발표 시각을 만들지 않습니다.
- daily.v1은 완료 입력 11건과 개별 수신 시각을 사용해 저장 개정본 해시를 확인합니다.
  delivery.v1은 대상·기준일·개정본·수신 시각을 확인하며 일괄 보고서는 수신 시각으로 연결합니다.
  기존 import에는 행별 외래 키가 없습니다. 직렬 쓰기와 단조 시계를 전제로 삽입 이후 같은 출처의
  첫 완료 영수증을 사용합니다. 원본 생산자나 거래 당시 보유 사실을 증명하지 않습니다.
- 항상 pit=false입니다. fixture는 시험, late는 사후 수신, reconstructed는 복원입니다.
  observed도 봉인 증거로 승격하지 않습니다. 근거가 없는 archive 출처는 제외합니다.
  이후 도착 자료의 존재나 개수를 과거 응답에서 설명하지 않습니다. 저장 시각을 소급 조작하거나
  과거 원본을 덮어쓰는 경우까지 보장하지 않습니다.
- 요청당 본문 검사량 16MiB, 완료 영수증 5만 건, 시계열 및 지표 각 3만 건, 일반 표별 3천 건과
  SQLite 실행 시간 제한을 둡니다. 한도 초과 또는 저장소 오류는 503으로 종료합니다.
  입력 파일에는 신뢰된 정규화 자료만 사용합니다. 임의 자유문 안의 모든 비밀값을 판별할 수는 없습니다.

검증은 `python3 -B -m pytest -q --confcutdir=mi_service mi_service/tests`로 실행합니다.
TCP가 제한된 환경에서는 `-k 'not real_cli'`로 실제 Handler에 HTTP 요청 바이트를 전달하는 검사까지 실행합니다.
