# 독립 MI 날짜·시각 조회 (DB Agent 및 WS0002)

기존 읽기 프로세스 한 개에 GET 경로를 추가합니다. 별도 포트나 쓰기 API는 필요 없습니다.
WS0012 수집 후보 `2f27d6cde2c1924ca0ca9ec37f28564e5d07f9c1`의 저장 계약을 소비합니다.
기존 WS0002의 `/v1/today`와 `/v1/chart` 호출은 그대로 둡니다. 새 결과는 과거 자료 열람용입니다.
판단·주문 입력이나 장전 봉인 증거로 쓰지 않습니다. 항상 `pit=false`, `decisionEligible=false`,
`evidence=retrospective_only`입니다. #88은 서울 08시 50분부터 수집하며 #86은 08시 50분 **전**에
판단을 끝내야 합니다. 이 일정에서는 당일 수집 결과를 해당 판단에 쓸 수 없습니다. 일정을 바꾸지 않았습니다.
시각을 맞춰도 별도로 인증된 당시 증거와 출처별 신선도 기준이 필요합니다.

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
  기존 `priceBasis`는 raw, adjusted, unknown입니다. 기준 미상은 원주가로 간주하지 않습니다.
- `indicator`는 같은 기간에 저장한 일별 지표 행입니다. 분봉 요청에서도 일별입니다.
  기존 `daily_indicator_points`만 있는 경우에는 다음 WS0017 규칙을 적용합니다.
  출처·origin·버전·설정 해시·지표별로 최신 저장본을 읽습니다. `t`는 계산 기록 시각이며
  `source_revision`은 입력 개정본 해시입니다. 실제 커밋 시각과 의존 봉 목록은 제공되지 않습니다.
  WS0017 v1의 저장 봉 날짜 달력(source_bar_dates)에 한해 설정·지표 행·입력 해시를 대조합니다.
  입력 봉이 계산 시각까지 종료·수신·저장됐는지 확인합니다. 외부 달력, 가격 기준 미상, 공급자 혼재,
  개정본 불일치나 의존 관계 미확인이면 값을 제외합니다. 더 오래된 계산본으로 대체하지 않습니다.
  제외 건수는 `indicatorsWithheld`입니다. 전부 제외하면 unverified, 일부 제외하면 partial입니다.
  확인된 준비 중 값은 null로 유지하며 미래 표시일은 제외합니다. 표가 없으면 not_installed입니다.
- `limit`은 각 목록별 1~100건이며 기본 30입니다. `rawNext`, `chartNext`, `indicatorNext`의 숫자를
  각각 `rawOffset`, `chartOffset`, `indicatorOffset`으로 전달합니다. null이면 끝입니다.
  나머지 요청 조건을 고정합니다. 시간 오름차순이며 동률은 식별자로 정렬합니다. 개정본 선택은
  공개·수집·삽입 시각·id 내림차순입니다. 지표는 t를 우선합니다. 오프셋은 0~30000입니다.
- 상태 empty는 자료 없음, partial은 일부 구성 누락, ok는 구성 존재를 뜻합니다. 품질과 준비 여부는
  각 행의 quality, ready, readiness에서 확인합니다. missing_at_cutoff는 당시 확인할 수 없다는 뜻입니다.
  `dailyStatus`는 당일 daily.v1 pair 영수증 상태입니다. no_run은 해당 시각까지 실행 근거 없음,
  not_due는 예정 전·휴장, unverified는 완료 입력 검증 불가입니다. 개별 자료 상태와 구분합니다.

## #93·#94 결합 시 v1 저장 지표

- `indicator_materializations`가 있으면 #94 기본 설정만 읽습니다. 같은 패키지에 #94 판정 모듈이
  없으면 `evaluator_unavailable`입니다. 저장본이 없거나 검증에 실패해도 새로 계산하거나 구형 표에서
  가져오지 않습니다. 조회 기간 이전 입력까지 검사하며 응답 순서는 날짜, origin, 가격 기준, #94 지표 순입니다.
- KIS 직접 수집 일봉은 `receiptKind=kis_series_timestamp`로 표시합니다. 수신 시각은 #93이 기록한
  captured이며 독립 영수증은 없습니다. 해당 작업의 요청 영수증이 보이면 완료 영수증도 필요합니다.
  일봉의 관측·발표·수신 및 available, inserted가 기준 시각을 넘으면 제외합니다. 당일에는 #94의
  확정 증명이 필요합니다. 미확정 봉은 다음 날에도 제외합니다. 명시한 만료 시각부터 stale입니다.
  원주가 unadjusted, 수정주가 adjusted, 지수 index_reported를 구분합니다.
- 각 날짜까지 같은 종목·출처·공급자·origin·가격 기준의 최신 봉으로 #94 입력 해시를 대조합니다.
  `barId`는 해당 날짜 봉, `inputWatermark`는 누적 입력, `source_revision`은 개별 지표 입력 해시입니다.
  지표의 `t`는 입력 포착 시각이며 `materializedAt`은 작성기가 지정한 계산 기준 시각입니다.
  v1에 별도 지표 삽입·커밋 시각과 값의 서명은 없습니다. 과거로 소급한 계산 기록이나 값 자체의
  위변조를 검증할 수 없습니다. 실제 당시 사용 가능성은 보장하지 않습니다.
- 봉이 있어도 계산 기준 시각이 늦거나 개정·설정·출처 검증에 실패하면 그 날짜 16개를
  `indicatorsWithheld`에 셉니다. 준비 중이면 null과 warming_up을 유지합니다.
  `briefKinds`는 GLOBAL과 요청 대상의 저장 요약 품질 또는 missing_at_cutoff입니다.
  한쪽이 부분 자료이거나 없어도 확인된 다른 자료를 반환합니다. ok는 요청 범위 구성 상태만 나타냅니다.
  별도의 DB-FIX `/v1/coverage` 공급원별 완전성이나 판단 가능성을 뜻하지 않습니다.

## 개정본과 오류

- 최신 개정본이 error, missing, stale이면 해당 값을 비우고 `revisionIssues`에 종류·대상·날짜·슬롯·
  출처·개정본·시각·사유를 기록합니다. 원자료는 `rawKinds`에도 표시합니다. 실패 행에 가격 기준이 없을
  수 있어 같은 출처·슬롯의 이전 가격으로 채우지 않습니다. 처리 가능한 공급사 실패 영수증도 확인합니다.
  시각·영수증·출처·저장 해시를 확인한 뒤 공개할 필드를 검사합니다. 완료 또는 부분 완료된 최신 행도
  공개할 수 없으면 `projection_rejected`로 표시하고 본문과 이전 성공본을 모두 제외합니다.
  오류·결측·노후 상태는 그대로 표시합니다. 차트에서 공급자와 가격 기준이 확인되면 해당 시계열에만
  공개 거부를 적용합니다. 아직 수신하지 않았거나 관측 구간이 끝나지 않은 개정본은 선택 대상에서 제외합니다.
  stale은 저장된 표시를 따릅니다. 표시가 없다고 신선하다는 뜻은 아닙니다. `dailyStatus`는 수집 작업 상태입니다.
- archive에서 공개 필드 선별 전에 하위 출처까지 모의 표시를 검사합니다. 발견하면 503
  `untrusted_provenance`로 거부합니다. fixture는 시험 전용으로 표시합니다.
- `integrity=local_digest_only`입니다. 원본 JSON을 파싱한 뒤 #88의 종류·키·품질·본문 해시를
  행 id와 대조합니다. daily.v1은 완료 입력으로 확인한 개정본과 정규화한 본문도 대조합니다.
  불일치는 503 `record_mismatch`입니다. 공급사 원문이 없어 response_sha256을 재검산할 수 없습니다.
  해시는 같은 DB에 있고 행 id에는 저장 시각이 포함되지 않습니다. 동시 변조·소급 저장 방지나 인증을
  보장하지 않습니다. 그런 증명이 필요하면 작성 측과 별도의 서명·시각·원문 보존 계약을 정해야 합니다.
- 직렬화한 UTF-8 응답 본문은 최대 768 KiB입니다. 초과 시 413 `response_too_large`만 반환합니다.
  `limit`, `previousLimit`과 조회 기간을 줄여 다시 요청할 수 있습니다. 몰래 잘라 보내지 않습니다.
  WS0002의 3초 한도를 고려해 GET 처리 시작부터 DB 열기·행 검사·직렬화까지 1.8초를 배정합니다.
  시간 초과는 503입니다. 소켓 전송과 운영 부하까지 포함한 3초 응답을 보장하지 않습니다.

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
  #88의 delivery.v1 daily_pair 오류·결측 영수증은 작업 해시와 일정을 확인한 뒤 같은 자료 날짜의
  GLOBAL 및 KR.010060 일일 원자료와 요약에 적용합니다. 이전 성공본은 숨기고 해당 실패를
  revisionIssues에 표시합니다. 완료와 실패 시각이 같으면 복구를 단정하지 않습니다.
  다른 종목이나 독립 시계열로 확대하지 않으며 daily.v1의 dailyStatus를 변경하지 않습니다.
  기존 import에는 행별 외래 키가 없습니다. 직렬 쓰기와 단조 시계를 전제로 삽입 이후 같은 출처의
  첫 완료 영수증을 사용합니다. 원본 생산자나 거래 당시 보유 사실을 증명하지 않습니다.
- 항상 pit=false입니다. fixture는 시험, late는 사후 수신, reconstructed는 복원입니다.
  observed도 봉인 증거로 승격하지 않습니다. 근거가 없는 archive 출처는 제외합니다.
  이후 도착 자료의 존재나 개수를 과거 응답에서 설명하지 않습니다. 저장 시각을 소급 조작하거나
  과거 원본을 덮어쓰는 경우까지 보장하지 않습니다.
- 요청당 본문 검사량 16MiB, 완료·오류·결측 영수증 5만 건, 개정 문제 100건, 시계열 및 지표 각 3만 건, 일반 표별 3천 건과
  SQLite 실행 시간 제한을 둡니다. 한도 초과 또는 저장소 오류는 503으로 종료합니다.
  입력 파일에는 신뢰된 정규화 자료만 사용합니다. 임의 자유문 안의 모든 비밀값을 판별할 수는 없습니다.

검증은 `python3 -B -m pytest -q --confcutdir=mi_service mi_service/tests`로 실행합니다.
TCP가 제한된 환경에서는 `-k 'not real_cli'`로 실제 Handler에 HTTP 요청 바이트를 전달하는 검사까지 실행합니다.
