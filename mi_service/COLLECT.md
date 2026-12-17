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

## 과거 날짜와 조회 시각

과거일 --day와 --late 조합에서는 기사 기준을 요청 시각과 해당 서울 날짜의 마지막 시각 중
이른 시각으로 제한합니다. 시각 없는 날짜는 UTC 일말까지 보류합니다.
그 이후 받은 FRED 값은 질의문에서 제외하고 실제 수신 시각과 수정본을 사후 자료로 보관합니다.
수신 전 asOf 조회에는 나타나지 않습니다. 늦게 들어온 날짜별 원문은 현재 시점의 history에서 확인합니다.
같은 서울 날짜에 과거 이틀을 수집하면 한 DB의 요청 한도와 단위 예산을 공유합니다.
이 단위는 달러 지출을 보장하지 않습니다. 공급사에서 합산 비용을 제한할 수 없으면 호출하지 않습니다.

## Agent 섹션 누락 및 날짜 진단

모든 지정 섹션 키가 필요합니다. 근거가 없으면 해당 항목은 정확히
`{"summary":"","source_ids":[]}`로 표시합니다. 설명만 있거나 ID만 있으면 오류입니다.
GLOBAL은 해외 야간시장·거시 발표와 일정·국내시장, OCI는 회사·시장·태양광 공급망·업종 정책을
각각 확인합니다. 회사 요약으로 공급망이나 정책 섹션을 대체하지 않습니다.
각 요약에 1~6개의 고유 정수 ID와 적어도 한 개의 유효한 출처가 필요합니다.
구조와 출처 시각을 검사하며 본문의 주장과 출처의 의미상 일치까지 보증하지 않습니다.
날짜만 있는 발행·갱신 근거는 기존 UTC 일말 기준을 통과할 때만 사용하며
실제 발행 시각이 없으면 publishedAt은 null입니다. UTC 일말은 시각 추정치로 저장하지 않습니다.
분명한 미래·잘못된 ID·중복 ID는 검증 오류입니다.
검색 결과 ID로 연결한 인용의 URL과 제목을 개별 검사합니다. URL을 새로 만들거나
쿼리·조각을 제거하면 다른 문서가 될 수 있으므로 해당 인용을 제외합니다.
같은 섹션에 다른 유효한 인용이 남아야 하며 다른 섹션의 출처는 빌리지 않습니다.
제외 건수는 해당 섹션의 excludedSources에 남깁니다. 하나도 남지 않으면
citation_query, citation_fragment, citation_title, citation_scheme, citation_format,
citation_authority 또는 citation_multiple로 보류합니다. 날짜 검증은 제외 전에 적용합니다.

필수 항목이 명시적으로 비었거나 출처가 부족하면 해당 요청의 상태는 missing, pair는 incomplete이고 종료 코드는 1입니다.
일부 또는 전체 보류는 partial_sections 또는 missing_sections로 구분합니다.
CLI 실패 결과의 failed_target, validation_stage와 해당 시 coverage, unavailable을 확인합니다.
인용 시각이 불명확하면 기존 pair 사유 invalid_response를 유지합니다.
GET /v1/receipts의 공급사별 reason은 partial_sections:events=missing처럼 표시합니다.
date_only는 발행일, update_only는 갱신일의 일말이 마감을 넘는 경우입니다.
그 외 오류에는 invalid_response:citation_id 같은 고정 단계만 붙입니다.
이전 영수증은 바꾸지 않습니다. 새 진단에는 본문·URL·오류 원문을 추가하지 않습니다.

부분 보고서 및 요약은 공개하지 않으며 완료된 입력만 캐시합니다. 이전 실패 이후
명시적 재시도는 기존 예약 비용에 추가됩니다. 승인된 비용 상한과 남은 요청 수를 먼저 대조합니다.

### 과거 인용의 날짜 진단

인용된 결과마다 발행일, 갱신일, 명시적 발행 시각을 검사합니다. 섹션당 첫 시간 오류를
기록한 뒤 다른 섹션도 검사합니다. 하나의 요약이 마감 이후 자료를 인용했으면 다른 출처가
유효해도 그 섹션을 보류합니다. 유효한 URL만 골라 시간 오류를 숨기지 않습니다.
한 섹션이라도 보류하면 보고서 쌍과 요약을 발행하지 않습니다.

- date_missing, date_invalid, date_after_report는 발행일 누락·형식 오류·보고일 초과입니다.
- update_invalid와 update_after_report는 갱신일 형식 오류와 보고일 초과입니다.
- publication_invalid, publication_after_cutoff, publication_mismatch는 발행 시각 형식 오류,
  마감 초과, 발행일과 시각 불일치입니다. date_only와 update_only의 UTC 일말 기준은 유지합니다.
- 제공된 갱신일은 lastUpdated 날짜로 보관합니다. 발행 시각이 없으면 publishedAt은 null입니다.
  기존 자료는 소급 수정하지 않습니다. 역사 자료의 사후 수신은 late이며 당시 관측 증거가 아닙니다.

## 선택 사항인 Luna 요약

독립 수집기에서만 `--summary-units N`으로 켭니다. 기본 동작은 기존 DAILY 저장입니다.
서버의 `OPENAI_API_KEY`와 `PRISM_MI_LUNA_MODEL`을 명시해야 합니다. 기존 Node MI의
OpenAI Responses 경로와 max 요청을 따릅니다. Python 공용 summary 역할의 low는 사용하지 않습니다.
설정 허용 형식은 `gpt-6-luna` 또는 이 이름에 YYYY-MM-DD가 붙은 버전입니다.
실제 계정에서 해당 ID와 max를 지원하는지 먼저 확인해야 합니다. CLI 표시 이름은 받지 않습니다.
응답의 모델 ID와 추론 강도가 요청과 정확히 일치해야 합니다. 다른 버전이나 강도로 전환하지 않습니다.

아래 예제는 앞의 임시 fixture DB에서만 실행합니다. 실제 키나 공급사 연결은 필요 없습니다.

```sh
python3 -B -c 'import json; from mi_service.tests.test_luna import sample,response; print(json.dumps(dict(sample(),luna=response())))' > "$work/summary.json"
python3 -B -m mi_service --root "$work/db" collect --fixture "$work/summary.json" --max-requests 12 --budget 34 --agent-units 10 --summary-units 5
```

- 원본 쌍을 커밋하고 같은 쓰기 잠금 아래에서 Luna 전송 예약까지 커밋합니다.
  SQLite 연결과 파일 잠금을 해제한 뒤 Luna를 한 번 호출합니다. 응답을 받은 뒤에는 쓰기 잠금을
  다시 얻어 예약 번호와 입력 버전을 확인하고 요약과 완료 영수증을 함께 저장합니다.
  파일 잠금 경합에만 50ms 간격으로 최대 4회 더 시도합니다. 저장 실패 시 미결 예약을 유지합니다.
  같은 버전의 동시 실행은 dispatch_uncertain으로 중단하며 전송을 반복하지 않습니다.
  검증 영수증과 DAILY 네 행의 동일 버전을
  확인합니다. 기존 수입 자료, 누락 섹션, 미완료 쌍은 요약하지 않습니다. 과거 기준 이후 수신한
  FRED 지표는 모델에 보내지 않습니다. 일곱 섹션의 검증된 문장과 허용 지표만 전송하며 URL과 원문 응답은 제외합니다.
- 최상위 status는 원본 결과입니다. 요약 요청 시 원본이 완료되면 summary.status와 reason이 추가됩니다.
  요약 실패 시 종료 코드 1이며 원본은 유지됩니다. requests는 합계이며 저장 장애로 불확실하면 null입니다.
  이미 완료된 원본도 같은 날짜로 재실행하면 공급사 재수집 없이 요약할 수 있습니다.
- 서울 날짜별 요청 한도와 예산에 요약 1회와 지정 단위를 포함합니다. 단위는 실제 결제액이 아닙니다.
  45초, 요청과 응답 각 64 KiB, 출력 2400토큰과 12000바이트, 항목당 500자 이내입니다.
  전송 전 설정·예산 차단은 해결 후 다시 실행할 수 있습니다. 전송 예약을 먼저 커밋합니다.
  같은 버전의 성공은 재사용하며 전송 이후 오류·중단은 --retry로도 재전송하지 않습니다.
  /v1/receipts의 luna.v1 기록과 공급사 내역을 대조합니다. 재시도 횟수는 0입니다.
- 키는 보고일과 기존 DAILY vintage입니다. 입력과 실제 수신 시각, 단계의 정렬된 JSON으로 계산한
  SHA-256을 inputDigest로 사용합니다. 새 원본 버전은 별도 행입니다. 모델·프롬프트 변경만으로 재호출하지 않습니다.
  ai_summary_v1은 쓰기 때만 추가합니다. 기존 summary와 /v1/today는 변경하지 않습니다.
- GET /v1/ai-summaries?day=2025-12-17 또는 from과 to로 이력을 조회합니다. asOf, limit, offset을
  지원합니다. 보고일 및 실제 생성·가용 시각 모두 조회 기준 이내인 행을 최신순으로 반환합니다.
  없으면 items는 빈 배열입니다. 조회는 모델 호출과 DB 변경을 하지 않습니다.
  evidenceIds는 원본 네 행 ID이며 payload의 섹션별 evidenceId는 그 버전의 섹션 키입니다.
  overnight, events, domestic은 GLOBAL에, company, markets, sector, policy는 KR.010060에 연결됩니다.
  ID 일치 검사는 문장 자체의 사실 검증을 보장하지 않습니다.
- created와 available은 수집기 UTC 시계 기준이며 fixture만 시험 시계를 사용합니다.
  origin과 inputPhase는 원본 값입니다. 지연 입력 또는 보고일 09시 이후 생성한 요약은 late입니다.
  모든 요약은 참고용으로 decisionEligible과 pit가 false입니다.
  중단하려면 --summary-units를 생략합니다. 기존 원본과 요약 이력은 보존합니다.

## 당일 장 시작 이후의 부분 출처

[Agent Web Search 결과 필드](https://docs.perplexity.ai/docs/agent-api/tools/web-search)에 따르면
date는 원래 발행일이고 last_updated는 갱신일입니다. 두 필드 모두 날짜 단위입니다.
published_at은 항상 제공된다고 가정하지 않습니다. 실제 수신 시각과 갱신일로 발행 시각을 채우지 않습니다.

- 당일 --late 실행이 거래소 개장과 기존 장전 마감 이후에 시작되고 수신·기록도 같은 서울 날짜일 때만 적용합니다.
  date_missing, date_only, update_only로 보류된 섹션의 모든 인용에 보고일과 일치하는 발행일 또는
  갱신일이 있어야 합니다. 잘못된 URL, 미래 날짜, 확인 가능한 마감 이후 발행 시각,
  날짜 모순이 있으면 해당 섹션을 보존하지 않습니다.
- /v1/receipts에서 daily.v1의 partial 항목에만 attempt.display가 붙습니다.
  sources에는 검색 결과 ID, 제목, HTTPS URL, 발행일, 갱신일, 명시된 발행 시각만 담습니다.
  발행일과 발행 시각을 모르면 각각 null입니다. captured는 응답 수신, available은 영수증 기록 시각입니다.
  origin은 실제 지연 수신이면 late, 시험이면 fixture입니다. pit와 decisionEligible은 false입니다.
- CLI의 display_sections는 출처만 기록한 섹션입니다. 보고서 쌍은 incomplete, 종료 코드는 1입니다.
  모델 문장, DAILY 보고서, Luna 입력으로 사용하지 않습니다. 과거일과 장전은 기존 검증을 유지합니다.

## GLOBAL 원출처 지정 재검증

같은 서울 거래일의 개장 이후, FRED 9건이 저장돼 있고 GLOBAL이 실패로 끝난 경우에만
`collect --late --retry`에 `--global-original HTTPS_URL RELEASE_AT`을 반복해 지정합니다.
기본 경로와 장전·과거일 검증은 그대로 유지합니다.

- 운영자가 실제 원문에서 확인한 이전 미국 거래일의 Nasdaq 게재 마감 기사 한 건과
  BLS ECEC 날짜별 보도자료 또는 연준 G.17 날짜별 발표문을 지정합니다.
  시각은 시간대를 명시합니다. 일정표와 갱신일은 발행 근거로 사용할 수 없습니다.
  Nasdaq 게재처와 기사 작성자는 구분합니다. 입력 시각은 운영자 확인값이며 자동 추출하지 않습니다.
- [Perplexity 검색 필터](https://docs.perplexity.ai/docs/agent-api/tools/web-search)로 발행일과
  갱신일을 요청 시각의 UTC 날짜 이전으로 한정합니다. 당일 문서를 놓칠 수 있는 보수적인 재검증입니다.
  검색 대상 URL만 전달하며 원문을 직접 내려받거나 모델에 검토 시각을 제공하지 않습니다.
  검색 결과의 ID, 정확한 HTTPS 주소, 섹션과 미국 거래일을 대조합니다.
  명시적 발행 시각이 있으면 검토 시각과 일치해야 합니다. 검색 결과가 날짜만 제공하면
  publishedAt은 null입니다. reviewedReleaseAt으로 누락이나 update_only를 통과시키지 않습니다.
  페이지 본문 진위와 요약의 의미 일치까지 자동 검증하지는 않습니다.
- requestCutoff는 요청 기준, received_at은 실제 수신, 영수증 at은 해당 결과의 가용 시각입니다.
  /v1/receipts의 accepted_originals는 GLOBAL 검증 결과입니다. attempt.display에는 출처만 노출합니다.
  partial의 출처는 참고용이며 해당 요약 문장은 저장하지 않습니다. 검증된 이전 거래일 원출처도
  다른 필수 섹션 누락 시 부분 영수증에만 보존할 수 있습니다.
- 국내 시장, OCI 기업·시장·공급망·정책은 별도 근거가 필요합니다. FRED의 관측일과 실제 수신 시각은
  구분합니다. 두 보고서의 동시 커밋 전에는 DAILY 내역과 AI 요약이 없어야 합니다.

## 공급원별 상태와 단건 복구

`GET /v1/coverage?asOf=2026-12-16T23%3A50%3A00Z`는 기준 시각의 서울 날짜에 대해
한 읽기 스냅샷에서 응답합니다. 조회 중 달력 계산, 외부 요청, DB 기록을 하지 않습니다.
기존 v1 DB에 선택 테이블이 없어도 조회할 수 있습니다.

- collectionPlan은 수집 시 기록한 거래소 달력으로 구한 로컬 08시 50분 작업 상태입니다.
  달력이 없으면 unknown입니다. pair는 GLOBAL과 OCI 합본의 마지막 영수증입니다.
  no_run, not_due, incomplete, complete 등을 개별 자료 상태와 분리합니다.
- feeds의 lastKnown은 기준 시각까지 수신·가용한 후보 중 관측일과 가용 시각이 가장 최근인 값입니다.
  시계열·수집 영수증·기존 요약은 각 계열에서 최근 32행씩 확인합니다. null은 이 범위에서 미확인입니다.
  ageSeconds는 가용 후, captureAgeSeconds는 수신 후 초입니다. observationAgeDays는 달력 일수입니다.
  수신이 최근이어도 관측일이 오래됐을 수 있습니다. 모든 결과의 pit와 decisionEligible은 false입니다.
- FRED.NASDAQCOM, FRED.SP500, FRED.VIXCLS는 기존 미국 거래일 달력의 직전 세션을
  비교 기준으로 씁니다. different_session은 관측일 차이입니다. 종가 시각은 공급사 발표 시각을 보장하지 않습니다.
  CPIAUCSL과 UNRATE는 월간 기준월, 나머지는 공급사별 달력을 따릅니다. release는 delivery.v1의
  마지막 명시적 발표·수정 영수증입니다. due_at, announced_at, received_at, vintage를 구분하며
  pending은 해당 버전의 예정 시각이 지났거나 발표됐고 완료 영수증이 없음을 뜻합니다.
  발표 일정이 없으면 일별 결측을 추정하지 않습니다. 새 수정본은 DELIVERY.md의 별도 vintage로 기록합니다.
- GLOBAL.overnight, GLOBAL.events, GLOBAL.domestic 및 KR.010060.company, markets,
  sector, policy는 각 섹션의 presentToday를 봅니다. collection과 attempt는 이를 묶은 공급 요청 상태입니다.
  분리 검증을 통과한 섹션만 daily_sections_v1에 보관합니다. 시간·출처가 불확실한 섹션의 문장,
  승인되지 않은 응답 본문은 저장하지 않습니다. 부분 자료는 DAILY 합본이나 Luna 입력으로 승격하지 않습니다.
- INDEX.KOSPI, INDEX.KOSDAQ, KR.010060은 ohlcv/KIS의 index_reported 또는 unadjusted
  일봉만 비교합니다. closeState는 시장 마감 여부입니다. pendingBar와 lastMinuteLabel은 참고용입니다.
  당일 확정 여부 및 지표는 동일한 asOf와 계열을 사용하는 지표 Handler에서 검증합니다.

기존 단발 명령에 `--only KR.010060`, `--only GLOBAL` 또는 `--only NASDAQCOM`처럼 대상 하나를
지정하면 해당 공급원만 최대 한 번 요청합니다. 다른 원본과 보고서 쌍은 변경하지 않습니다.
기존 거래일·지연·인증·예산·미결 전송 보호를 유지합니다. --global-original 및 --summary-units와
함께 사용할 수 없습니다. source_saved는 단건 저장 또는 캐시 재사용입니다. /v1/coverage에서 확인합니다.
실패 후에는 명시적 --retry가 필요합니다. 완료된 자료는 재사용하며 미국 종가의 관측일이 기대 세션보다
이전일 때만 --only와 --retry 조합으로 해당 종가를 다시 확인합니다. 과거 쌍을 소급 수정하지 않습니다.
새로운 정기 실행이나 공급사 발표 일정이 자동 등록되지는 않습니다.

coverage는 저장·가용·수집 시각과 본문 내 근거 시각을 확인한 후 최근 후보를 고릅니다.
저장 시각이 asOf와 같으면 포함하고 1µs라도 늦으면 제외합니다. FRED 원본 영수증의
reportDate는 요청일, capturedAt은 수신, receiptAt은 영수증 기록 시각입니다. 서울 요청일
09시 이후 수신은 late, 그 전은 receipt로만 표시합니다. 실제 개장 여부나 당시 판단에
쓰였다는 의미는 없습니다. 시험은 fixture이며 공급사 빈티지는 발표 시각이 아닙니다.

### FRED 영수증을 별도로 시계열에 저장하는 오프라인 명령

검토용 **격리 사본**에서만 실행합니다. archive 사본은 아래처럼 지정하며 fixture는
--archive를 생략합니다. 공급사 연결이나 인증 설정이 필요 없습니다.

```sh
python3 -B -m mi_service --root "$COPY" normalize-fred --day 2026-12-17 --archive
```

하루의 daily.v1 FRED 성공 영수증 1~32개를 대상으로 합니다. job, 요청일, HTTP 상태,
수신 순서, 동일 세션 해시, 대상과 저장된 필드를 검사합니다. 원 응답 해시는 형식만 확인하며
응답 재검증이나 누락된 달력 복원은 수행하지 않습니다. 일치하지 않으면 전체를 취소합니다.
receipts는 근거 순번, missing은 성공 영수증이 없는 계열, inserted는 신규 행 수입니다.
기존 series의 DAILY 일봉 키(요청일과 원본 입력의 해시)를 재사용하므로 반복 실행과 후속
합본 작성은 같은 입력을 중복 저장하지 않습니다. 원본과 기존 행은 수정하지 않습니다.

관측일, 수신 시각, realtime_start를 보존하고 publishedAt은 null입니다. 새 archive 행은
사후 정리한 late이며 available은 이번 정리 시각, inserted는 실제 삽입 시각입니다.
원본의 도착 여부는 coverage에서 봅니다. chart의 FRED 일봉은 보고서나 장전 증거가 아닙니다.
GLOBAL·OCI 쌍이나 요약을 생성하지 않습니다. 쌍을 요구하는 asof 검증도 완화하지 않습니다.
