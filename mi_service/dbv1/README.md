# 독립 DB 계약 v1 · 검토 후보

기존 mi_service의 /v1, CLI, 스키마 버전, Dashboard를 유지합니다. 별도 루프백 프로세스가 전용 SQLite의 db1_ 테이블을 사용합니다. 직접 주문·판단·운영 배포 경로가 없습니다. 기본 실행에서 외부 연결과 쓰기 API가 꺼져 있습니다.

| 블록 | 실제 구현과 저장 |
|---|---|
| DB01·02, W01~04 | core.Store.reserve, worker.Worker, schema.sql의 db1_runs/history/attempts/budget/pages/inbox. 요청 본문·달력·설정 해시와 멱등 키, 300초 임대, 소유 번호와 커밋 직전 검사 |
| DB03~06·08, W06 | adapters.Approved, intake, db1_responses/raw/inputs/facts. 원본 JSON은 인증 정보를 제외한 정규 JSON 해시로 보존합니다. 공급자 전송 바이트와 다를 수 있습니다. 미확인 버전은 사실로 승격하지 않습니다. |
| DB07·13·16·18, R03·04·06 | market, db1_bars/sets. KIS 미수정 주가와 지수 원단위, 확정 거래 봉만 사용합니다. 실제 관측 순서 기준 SMA5/20/61/121, 첫 N개 이전 null, 소수 8자리 짝수 반올림입니다. 누락 세션과 준비 중인 지표를 구분합니다. |
| DB09~12·14·15, W05, E01~06 | luna, db1_validated/summaries/evidence/quality. 동일 자료·버전은 재사용합니다. 모델 불확실 전송은 자동 재호출하지 않습니다. 검증 후 게시 중단 시 저장된 검증본으로 원자적 게시만 재개합니다. |
| DB17, R01·02·05·07·08 | api.Handler, read.intelligence. 한 읽기 트랜잭션에서 선택합니다. Markdown과 PNG는 응답에서만 생성합니다. |
| 이관·품질 | rehearse.rehearse, db1_migration, tools/dbv1_quality.py. 외부 판정자가 고정한 두 모드별 분자와 분모를 검사합니다. |

## 재현

저장소 루트에서 Linux Python 3.12와 pytest를 사용합니다.

```sh
umask 077
export PYTEST_DISABLE_PLUGIN_AUTOLOAD=1 PRISM_DISABLE_SIGNAL_PUBLISH=1
python3 -m pytest --confcutdir=mi_service -q mi_service/tests/test_dbv1.py
python3 -m pytest --confcutdir=mi_service -q mi_service/tests/test_dbv1_tcp.py
python3 -m pytest --confcutdir=mi_service -q --durations=5 mi_service/tests
python3 tools/dbv1_cycle.py cycle-001
```

첫 명령은 공급사 고정 응답과 실제 HTTP 파서·SQLite를 사용합니다. 두 번째는 운영 설정 상속 없이 임시 DB와 임의 포트에서 CLI, 역할 분리, 저장 후 체크포인트와 GET을 확인합니다. CI는 세 번째 명령으로 레거시까지 한 번에 실행합니다. 마지막은 자체 회귀 결과를 .local/artifacts/db-refactor 아래 새 디렉터리에 저장합니다. 전체 test_dbv1*.py가 통과하면 0, 실패하면 1, 필수 검증이 누락되면 2로 종료합니다. STUMPY 대조는 선택 사항입니다. 외부 통계 등급은 자체 회귀와 분리합니다. [독립 실행 계약](FIXHIGH.md)에 따라 별도 세션의 증거를 대조합니다.

## 독립 실행

달력은 기존 SessionCalendar의 source, revision, coverage, sessions 형식입니다. 이전 거래일도 포함합니다. symbols 기본값은 010060, INDEX.KOSPI, INDEX.KOSDAQ입니다. due는 세션 날짜별 소스명과 UTC 마이크로초 시각(+00:00) 사전입니다. 명시한 null은 비발표, 누락된 날짜는 CADENCE_UNKNOWN입니다. 설정을 바꾸려면 별도 후보를 만듭니다.

```sh
work=$(mktemp -d)
python3 -B -m mi_service.dbv1 init --root "$work/db" --calendar "$CALENDAR"
python3 -B -m mi_service.dbv1 serve --root "$work/db" --port 0
```

상위 프로세스가 PRISM_DB_READER에 독립적인 32자 이상 영숫자 토큰을 전달합니다. 읽기는 GET 전용 프로세스로 분리합니다. 쓰기는 별도 PRISM_DB_WRITER와 --plan 인자가 모두 있어야 합니다. 각 요청은 해당 역할의 Bearer 인증을 사용합니다. 외부 호출은 검토된 격리 계획에만 --network를 별도 지정합니다. 실행 로그에 인증 헤더와 원문을 남기지 않습니다.

- POST /api/collection/run은 application/json을 받고 202와 Location을 반환합니다. mode는 incremental, backfill, reprocess, validate입니다. sources는 fred, kis, macro, us, domestic, fx, industry, company, regulation, supply, schedule 중 선택하고 symbols는 등록 문자열 배열입니다. target_date는 한국 거래일, cutoff_at은 해당 일자의 시간대 포함 시각, idempotency_key는 96자 이하 고정 키입니다. 같은 요청은 같은 ID, 키 충돌은 409입니다. GET /api/collection/runs/{id}에서 시도와 실패 이력을 확인합니다.
- GET /api/intelligence/read?symbol=010060&from=2026-09-11&as_of=2026-12-17T08:30:00%2B09:00&track=both&format=json 에서 historical은 전일까지, daily_detailed는 해당 세션입니다. format=markdown도 지원합니다.
- [GET /api/pattern/search](PATTERN.md)는 OCI 1분·5분·일·주봉을 각각 비교합니다. 지표 저장은 별도 로컬 갱신 명령에서만 수행합니다.
- GET /api/market/read?symbol=010060&as_of=2026-12-17T08:30:00%2B09:00&interval=1d&bars=120&indicators=SMA5,SMA20&format=png 에서 format=json도 지원합니다. 1m·5m은 당일만 허용합니다. 1d·1w는 거래 달력을 따릅니다. 5m은 확정 1분봉 다섯 개, 1w는 해당 주 전체 거래일을 요구합니다. 결측을 만나면 이동평균 계산 구간을 새로 시작합니다. X-Data-Version, X-Data-Status, X-Data-Origin, X-Data-Lane을 함께 확인합니다.
- 두 GET의 기본 origin=live는 수신·공개·저장·준비 상한을 적용합니다. 명시적인 origin=reconstructed는 당시 공개가 검증된 버전만 그 공개 시점으로 다시 구성하며 실제 수신과 게시가 조회 상한보다 늦을 수 있습니다. retrospective=true이며 당시 의사결정 증거로 사용할 수 없습니다. 원본 없는 과거 조회는 404입니다. 보고서가 없으면 FRED 수집만으로 완성으로 판단하지 않습니다.

### 실행 결과 판독

페이지 DONE은 응답 처리 상태입니다. 실행 성공을 판정할 때 요청한 소스별로 대상 거래일의 daily_detailed 요약과 근거를 조회 규칙으로 다시 확인합니다. 장 종료 이후에는 종가 시점의 historical 저장본도 확인하며 이 블록은 이후 거래일부터 조회됩니다. 기준·게시 시각이 모두 같으면 마지막에 추가한 판본을 선택합니다. live 상세는 실행 종료 시각으로, reconstructed 상세는 요청 시각으로 확인하며 원래의 준비 시각을 보존합니다.

- 필수 소스의 적격 사실이 없으면 NO_ELIGIBLE_FACTS, 해당 판본을 읽을 수 없으면 NOT_VISIBLE을 기록합니다. 보존한 페이지가 있으면 PARTIAL, 결과도 없으면 FAILED입니다. FRED의 빈 응답은 예정이 없다고 확인되지 않는 한 NO_RELEASE로 남습니다.
- 달력에 명시한 비발표 또는 예정 시각 전에는 실행 조회의 no_publication_expected에 소스·트랙별 CLOSED 또는 NOT_DUE가 표시됩니다. 이 경우 실행이 성공해도 요약이 없을 수 있습니다. 달력 누락은 면제하지 않습니다.
- validate는 무결성만 검사합니다. kis 단독 요청은 차트 전용입니다. reprocess는 요청한 소스 범위에서 기존 사실을 다시 평가합니다. 이미 완료된 실행 기록은 변경하지 않습니다.

## 공급사 계획과 제약

계획 파일은 권한 0600, 단일 요청 전용입니다. request에는 멱등 키를 제외한 다섯 필드를 넣습니다. 배열은 정렬하고 cutoff_at은 UTC 마이크로초로 고정합니다. max_requests는 0~128, max_units는 관리자가 지정한 총 예약 단위, units는 fred, perplexity, luna별 보수적인 요청당 상한입니다. 예약은 재시작 후에도 유지됩니다. 실제 청구액은 별도 검증합니다. pages는 소스별 최대 16페이지 배열입니다. 계획 해시 변경은 새 요청이므로 실패 건 수동 검토 없이 바꾸지 않습니다.

- fred 페이지는 series, observation, vintage, unit을 명시합니다. FRED_API_KEY가 필요합니다. 관측일, 조회 vintage 및 발표 시각은 별도입니다. 미발표와 결측을 0으로 저장하지 않습니다.
- 9개 검색 프로필은 PERPLEXITY_API_KEY와 기존 Search 경로를 사용합니다. 제목·URL에 한정한 보수적 추출이며 날짜만 있거나 수정 시각만 있는 문서를 과거 원본으로 인정하지 않습니다.
- 과거에는 각 페이지의 proofs에서 원문 레코드의 store.digest를 키로 original_version=true, evidence_id, published_at을 독립 검증해야 합니다. 증거가 없는 과거 유료 조회를 반복하지 않습니다. 증거 파일의 진위 확인은 공급사 자료를 가진 검증자가 수행합니다.
- kis는 기존 읽기 전용 수집기에서 별도 확인한 기록만 받습니다. 이 서버는 KIS에 접속하지 않습니다. provider=KIS, receipt_verified=true, records 배열과 그 store.digest인 sha256이 필요합니다. 각 기록에는 symbol, date, interval, basis, revision, confirmed=true, status=traded, open/high/low/close/volume과 분봉 start가 필요합니다. 확인된 당시 버전과 공개 시각이 없으면 과거 복원에 사용하지 않습니다. 단순 분봉 집계와 미확정 봉은 제외합니다.
- 모델 설정은 model=gpt-6-luna, OPENAI_API_KEY, reasoning=max, store=false입니다. 지원되지 않으면 중단합니다. 허용된 문구·사실 ID·수치 참조를 엄격히 대조하므로 자유 서술과 해석은 검토 대상입니다. 토큰은 응답 기준입니다. 네트워크 호출은 DB 잠금 밖입니다. 429와 일부 5xx는 소스 페이지당 최초 포함 최대 3회, 인증 실패와 전송 불명은 자동 재호출하지 않습니다.
- 수집 시각이 요청 cutoff보다 늦으면 해당 실행의 장전 요약에는 들어갈 수 없습니다. 이후 같은 세션에서 실제 수신 이후 cutoff로 reprocess할 수 있습니다. 공휴일이나 미확인 시각을 다른 날짜로 치환하지 않습니다.

## 검증 및 원복

tools/dbv1_samples.py CALENDAR NEW_MANIFEST로 고정한 20개 층화 표본과 추가 이틀에 대해 초안 이후 독립 읽기 담당자가 tools/dbv1_get.py MANIFEST SHA PORT NEW_AUDIT를 실행합니다. 읽기 키만 전달합니다. live와 --origin reconstructed를 다른 파일로 보존하고 각 44개 응답의 상태·길이·해시를 외부에서 대조합니다. 오류 응답은 성공에 포함하지 않습니다.

rehearse.rehearse(source, new_directory, calendar_dict)는 중지된 격리 원본과 새 경로만 사용합니다. 백업, 복구, 키 대조, 250건 단위 분류, 재실행, 외래 키와 기존 조회를 확인합니다. 출처가 불충분한 레거시는 원본을 보존하고 격리합니다. 원복은 새 프로세스를 종료하고 이전 읽기 경로를 유지하는 방식입니다. 운영 전환·동시 쓰기 증분 동기화와 실제 Luna 독립 품질 평가는 별도 승인 및 검증 대상입니다.

### 과거 공개 증거가 아직 없을 때

검토자가 격리된 사본에서 먼저 backfill 계획의 capture_only를 true로 지정하면 FRED·검색 원문과 최초 수신 시각만 저장합니다. KIS는 이 단계에 포함하지 않습니다. REVIEW_PENDING은 요약 성공이 아닙니다. 상태의 pages에서 소스·페이지별 sha를 확인합니다. 이후 동일 대상·시각·페이지와 경제 쿼리에 대해 새 멱등 키로 capture_only를 해제하고 페이지에 response_sha 및 검증된 proofs를 지정합니다. FRED와 검색의 과거 검토에는 최초 보관 응답의 소문자 64자리 SHA-256이 필수입니다. 누락·형식 오류는 REPLAY_PIN_REQUIRED, 보관본 부재는 REPLAY_MISSING, 해시 불일치·본문 손상은 REPLAY_MISMATCH로 거부합니다. 이때 공급사를 다시 호출하지 않으며 이전 사실로 Luna 정제도 시작하지 않습니다. 새 과거 원문은 capture_only에서만 수집합니다. 수신 시각은 그대로 유지하고 정제·게시 시각은 새로 기록합니다. 원문과 검증표는 저장소 밖에서 취급합니다.

### 원문 검토와 상세 근거

Search 결과의 제목과 검색용 발췌는 원문을 찾기 위한 정보입니다. 기존에 게시한 보고서는 읽을 수 있습니다. 새 수집에서 제목만 있으면 DISCOVERY_ONLY로 격리하고 새 보고서의 근거로 사용하지 않습니다. 수집기가 검색 URL에 접속하지 않습니다.

1. 격리 DB의 backfill에서 capture_only로 검색 페이지를 먼저 고정합니다. 검토자는 원출처와 해당 판본·공개 시각·주체·비교 기준을 독립적으로 확인합니다. 원문과 검토표는 비공개로 보관합니다. 해시 일치만으로 원출처 진위를 증명할 수 없습니다.
2. 같은 페이지에 response_sha를 지정하고 proofs의 키로 해당 검색 결과 객체의 store.digest를 사용합니다. 기존 original_version, evidence_id, published_at에 document와 document_sha를 추가합니다. document_sha는 document 전체의 store.digest입니다. 조건을 충족하지 못하면 해당 문서를 제외합니다. 조회·재검토 중 외부 URL을 따라가지 않습니다.
3. document에는 url, profile, scope, market, market_date, published_at, format, body, body_sha256, facts를 넣습니다. URL은 검색 결과와 정확히 일치해야 합니다. market_date는 대상 한국 세션, published_at은 검토한 판본의 시간대 포함 원래 공개 시각입니다. 직전 거래일 마감 초과부터 기준 시각까지의 판본만 지원합니다. 현재 text/plain;charset=utf-8 형식의 64 KiB 이하 본문만 받습니다. body_sha256은 줄바꿈 등 변환 없이 UTF-8로 인코딩한 body의 SHA-256입니다. PDF·HTML·제목·검색 요약을 본문으로 대체하지 않습니다.
4. facts는 서로 겹치지 않는 원문 순서의 1~8개 항목입니다. start, end는 UTF-8 바이트 기준 반개구간이며 LF로 구분된 한 줄 전체를 가리킵니다. 각 항목에 subject, event_id, event_at, observation_date, comparison, value, unit을 명시합니다. 시각 추정은 허용하지 않습니다. 수치가 있는 줄은 부호와 소수 자릿수를 포함한 문자열 한 개와 허용 단위 하나를 원문과 대조합니다. 비수치 사건은 value와 unit이 모두 null입니다. 지원 프로필·시장·단위는 excerpts.py에 정의합니다. 예정 일정과 복합 수치는 검토 대기입니다. 실행 가능한 합성 예시는 mi_service/tests/test_dbv1_excerpt.py의 original과 replay입니다.
5. DB는 기존 검색 응답, 페이지 해시·결과 위치, 최초 검색 수신 시각, 별도 원문 확보 시각과 원문 위치를 구분합니다. 원문을 나중에 확인해도 검색 수신 시각으로 소급하지 않습니다. 이 경로는 명시적 reconstructed 조회 전용입니다. Luna는 수치가 가려진 검증 문구와 수치 참조를 그대로 반환해야 합니다. 서버가 검증된 값을 Markdown에 복원합니다.

### 검토된 구형 FRED 정규화 자료의 제한적 복원

기존 daily.v1 수집기의 response_sha256은 보관되지 않은 HTTP 바이트의 해시입니다. payload는 별도 정규화 자료입니다. 이 해시로 payload의 진위를 입증하거나 기존 replay 캐시를 만들 수 없습니다. 신뢰할 수 있는 독립 원장 내보내기와 공식 발표 판본 검토가 모두 끝난 경우에만 아래 경로를 사용합니다. HTTP 요청자는 파일·증거를 제출할 수 없습니다.

1. 검토자는 원장 출처와 생산자, 세션 해시, 판본을 독립 대조합니다. 종료된 사본에서 WAL을 반영한 단일 SQLite 내보내기(DELETE 저널 형식)를 별도로 고정합니다. 원본의 저널 설정은 변경하지 않습니다. DB와 공식 근거 파일은 각각 16 MiB 이하의 비공개 일반 파일로 준비합니다. Python 3.12의 SQLite deserialize 지원이 필요합니다.
2. 서버 계획은 backfill, sources=["fred"], capture_only=false로 한정합니다. pages.fred의 각 원소는 legacy_fred 하나만 갖습니다. 그 값에는 archive와 artifact의 절대 경로, archive_sha256(파일 바이트), seq, session_sha256, response_sha256(영수증에 기록된 해시), payload_sha256(정규화 JSON의 store.digest), trusted_export=true, proof, proof_sha256(proof의 store.digest)을 지정합니다. 직전 예약과 완료가 연속이고 이후 동일 작업이 없는 current 상태의 DGS2·DGS10만 허용합니다.
3. proof에는 kind=reviewed_fred_release_v1, evidence_id, original_version=true, artifact_sha256(공식 근거 파일 바이트), url(공식 FRED 계열 주소), series, observation, vintage, value(십진 문자열), unit=percent, published_at(시각대 포함 실제 공개 시각)을 지정합니다. 공개 시각은 미국 중부 판본일에 속하며 실제 수신과 요청 상한을 넘지 않아야 합니다. 원문 진위와 해당 값·판본의 공개 시각은 검토자가 확인해야 합니다. 파일 해시 일치, 그래프 갱신 시각, 발표 예정표만으로 승인하지 않습니다.
4. 기존 POST /api/collection/run과 실행 조회를 사용합니다. 원장 검증 실패는 REPLAY_ 오류로 중단하며 FRED를 재호출하지 않습니다. 검증된 입력의 요약에는 별도의 기존 Luna 권한과 예산이 필요합니다. pages.sha는 검토 묶음의 해시이며 공급사 응답 캐시에 사용하지 않습니다. GET /api/intelligence/read에서 origin=reconstructed를 명시해 evidence_type=legacy_normalized, observation_date, revision, published_at, first_seen_at, imported_at, ready_at을 확인합니다. 수신·가져오기·게시 시각을 과거로 옮기지 않습니다. FRED 범위의 성공만으로 시장·업종·기업 전체 보고서나 당시 의사결정 근거가 확보되지 않습니다.

### 당일 검색과 검토된 원문을 연결하는 절차

기본 설정에서는 Search 제목과 발췌를 사실로 게시하지 않습니다. 이 경로는 **별도의 신뢰된 발행처 수신기와 독립 검토가 있는 환경**에서만 사용합니다. DB 서버는 검색 결과 URL을 열지 않으며 영수증을 대신 작성하지 않습니다. 파일 해시는 바이트의 일치를 검사합니다. 원문을 실제로 어디서 받았는지, 작성자와 판본이 맞는지는 승인된 수신기와 검토자가 확인해야 합니다.

1. 새 격리 DB를 초기화할 때 달력에 live_publishers를 추가합니다. 키는 검색 프로필이고 값은 허용 규칙 배열입니다. 규칙 하나에 producer와 author(검증한 수신기·발행자 ID), host(소문자 정확한 호스트), scope, market, subject를 지정합니다. 와일드카드나 임의 하위 도메인은 허용하지 않습니다. 규칙 없는 프로필은 차단합니다.
2. 당일 incremental 계획에 capture_only=true와 프로필별 pages 배열 하나씩을 지정합니다. 배열의 유일한 원소는 빈 객체입니다. Search 예산과 권한은 기존 설정을 따릅니다. POST /api/collection/run 후 실행 조회의 REVIEW_PENDING은 검색 결과 보관까지만 의미합니다. 승인된 검토자가 비공개 보관본에서 실행 ID, 페이지 1의 응답 해시, 결과 인덱스와 해당 객체의 store.digest를 대조합니다.
3. 수신기는 사전에 승인한 발행처 경로에서 독립적으로 확보한 원문과 영수증을 제공합니다. 최초 버전은 리디렉션 없는 HTTPS 200, text/plain;charset=utf-8 원문 그대로만 허용합니다. 영수증 JSON은 서비스 사용자 소유의 비공개 일반 파일로 8192바이트 이하입니다. 필드는 producer, author, profile, url, status(200), redirects(0), format, published_at, received_at, body_sha256, run, index(0부터), item_sha, response_sha입니다. 마지막 네 값은 검색 실행·결과를 고정합니다. body_sha256은 원문 UTF-8 바이트의 SHA-256입니다. 수신 시각을 검색 시각이나 발행 시각으로 대체하지 않습니다.
4. 검토자는 새 incremental 계획에 같은 거래일·종목을 지정합니다. capture_only는 해제하고 프로필별 한 페이지에 live_review만 넣습니다. 이 객체는 run, index, item_sha, response_sha, receipt(영수증 절대 경로), receipt_sha256(파일 바이트), proof로 구성합니다. proof는 위 원문 검토의 original_version, evidence_id, published_at, document, document_sha입니다. 한 프로필에서 한 번에 원문 하나와 동일 주체의 최대 8개 사실을 검증합니다. 프로필·발행자·판본·본문·대상 범위 불일치나 검토 실패 시 Search를 재호출하지 않습니다.
5. 각 단계는 별도 고정 계획과 멱등 키를 사용합니다. 같은 실행 재개에는 기존 키를 사용합니다. 검증 시각이 요청 cutoff_at보다 늦으면 PARTIAL과 REPROCESS_REQUIRED를 확인합니다. 같은 거래일에 검증 이후 실제 기준 시각으로 mode=reprocess, pages={}인 새 계획을 실행합니다. 요약에는 별도 Luna 권한과 예산이 필요합니다. 다른 세션으로 넘기거나 과거로 소급하지 않습니다.
6. GET /api/intelligence/read의 origin=live에서 search_received_at, first_seen_at(원문 수신), published_at, verified_at, ready_at과 조회 상한 as_of를 확인합니다. 조회 시 추가 저장이나 공급사 요청은 없습니다. 검색 원문과 작성자 ID는 외부 읽기 응답에 싣지 않습니다. backfill과 reconstructed 경로는 별도입니다.

### BLS CPI 원문 수신기

고정 출처는 [미국 노동통계국 CPI 발표문](https://www.bls.gov/news.release/cpi.nr0.htm)입니다. 저장소의 [공식 지표 계약](../../prism_core/us_official_macro_sources.py)과 [CPI 페이지 예시](../../tests/test_us_official_macro_sources.py)를 따릅니다. 일반 수집기의 링크 탐색이나 리디렉션 처리는 사용하지 않습니다. 이 주소는 최신본으로 바뀌므로 과거 백필에는 사용할 수 없습니다.

- 새 격리 DB의 live_publishers.macro 배열에 승인된 경우에만 아래 규칙을 넣습니다. 기존 달력·서비스는 바꾸지 않습니다.
- 서버 운영자가 준비한 비공개 계획과 확인서는 사용자 소유 일반 JSON 파일이며 권한은 0600입니다. 검색 실행과 같은 DB를 사용합니다. 계획에는 run, index, item_sha, response_sha, symbols, issue(USDL-YY-NNNN), period(관측월 YYYY-MM), release_at(독립 확인한 발표 예정 시각을 UTC 마이크로초 +00:00으로 표기)을 넣습니다. URL·키·헤더 입력은 받지 않습니다.

```json
{"producer":"bls-cpi-v1","author":"BLS","host":"www.bls.gov","market":"US","scope":"GLOBAL","subject":"Consumer Price Index for All Urban Consumers"}
```

```sh
python3 -B -m mi_service.dbv1.bls_cpi --root "$DB" --plan "$PLAN"
# Only after local approval of the exact source and current release
python3 -B -m mi_service.dbv1.bls_cpi --root "$DB" --plan "$PLAN" --network
# Offline, only after independent review
python3 -B -m mi_service.dbv1.bls_cpi --root "$DB" --plan "$PLAN" --confirm "$CONFIRM"
```

1. 기본 동작은 오프라인입니다. 당일 macro 캡처에서 정확히 같은 URL의 검색 결과와 응답 핀을 확인합니다. PREFLIGHT는 수신 성공을 뜻하지 않습니다. 공식 발표가 검색보다 늦거나 세션이 다르면 중지합니다. PPI나 다른 링크로 대체하지 않습니다.
2. 명시적으로 승인한 archive에서만 HTTPS GET을 한 번 보냅니다. DB 루트의 bls-cpi-한국날짜 폴더가 중복 전송을 막습니다. 200, HTML, 전송 시각과 120초 이내 HTTP Date, 최대 3MB, 압축·리디렉션 없음이 필요합니다. 응답을 다 받은 시각을 기록합니다. source.html과 capture.json을 외부에 게시하지 않습니다. 전송 중단이나 검증 실패 시 폴더를 삭제해 재시도하지 않습니다.
3. REVIEW_PENDING에서 원문과 원판본을 독립 대조합니다. 확인서에는 original_version=true, source_sha256(실제 HTML 바이트), published_at(확인된 실제 공개 시각), issue, period, value(방향을 반영한 십진 문자열)를 넣습니다. 보도 제한 해제 시각이나 HTTP Date만 보고 공개를 확정하지 않습니다. 확인할 수 없거나 지연·수정됐으면 승인하지 않습니다. 단일 pre 안에서 연락처 두 줄이 생략되거나 지정 형식과 일치하는 경우에만 전월 대비 계절조정 CPI-U의 첫 절을 읽습니다. 명시된 increased와 decreased만 지원하며 보합·불명확한 표현은 미확인으로 둡니다. 관측월은 observation_period로 표시하고 날짜형 필드에는 해당 월 1일을 월 단위 키로 사용합니다.
4. REVIEW_READY는 검토 입력 생성까지만 뜻합니다. receipt.json은 원문 HTML과 추출한 UTF-8 문장의 해시를 구분합니다. 문장에는 공백 정규화만 적용합니다. review.json의 객체를 새 incremental 계획의 pages.macro 배열에 한 번 넣습니다. 입력기는 HTML과 확인서를 다시 대조합니다. 검증 시각이 상한 이후이면 기존 절차대로 같은 날 reprocess합니다. 동부 오전 8시 30분은 한국 장 마감 이후입니다. 저녁 상세와 종가 요약의 결과를 분리하고 장전 근거로 소급하지 않습니다.

[2026년 11월 CPI 발표](https://www.bls.gov/news.release/archives/cpi_12102026.htm)의 하락 사례는 원문 표현에 있는 크기 0.1과 확인서의 부호 포함 값 -0.1을 구분합니다. 원본 HTML과 첫 절의 해시를 각각 보존하고 하락 시 영수증의 normalization에 규칙 버전, 방향, 크기와 부호 포함 값을 기록합니다. 같은 발표문의 이전 두 달 비교 수치는 해당 월의 사실로 저장하지 않습니다. 과거 링크는 형식 검토용이며 수신기는 계속 고정된 최신 CPI 주소만 사용합니다.

### BLS PPI 원판본 한 건의 야간 복원

서버 전용 계획의 `pages.macro`에 `{"bls_ppi":{"artifact":"…","proof":{…},"proof_sha256":"…"}}` 한 건만 둡니다. macro 단독 backfill 전용입니다. 기존 Search 캐시 키와 섞지 않습니다. 원문은 현재 사용자 소유의 비공개 UTF-8 HTML 파일(절대 경로, 최대 3 MB)입니다. 수집기는 URL을 호출하지 않습니다. 요약 생성은 기존 Luna 승인과 예산 검사를 따릅니다.

- 검토자가 공식 원판본, 실제 공개 시각과 최초 수신 기록을 독립 대조한 경우에만 사용합니다. `proof`에는 `url`(https://www.bls.gov/news.release/archives/ppi_12152026.htm), `original_version=true`, `issue`(USDL 번호), `period=2026-11`, `evidence_id`, `published_at`, `received_at`, `source_sha256`(원본 바이트), `value`(최종수요 계절조정 전월비 퍼센트, 부호를 반영한 소수 한 자리 문자열)를 넣습니다. `proof_sha256`은 `mi_service.store.digest(proof)`입니다. 해시는 검토 후 변경을 탐지합니다. 발행처 인증과 최초 수신 사실은 검토자가 확인해야 합니다.
- 12월 15일 미국 동부 08:30 공개가 별도로 확인되어야 합니다. 보도 제한 해제 시각만으로 확정하지 않습니다. 직전 마감 초과부터 조회 기준 이하까지 적용하므로 15일 장전에는 제외하고 16일 장전 복원에만 쓸 수 있습니다. 17일 당일 자료로 반복하지 않습니다. 관측월 키는 11월 1일이며 발표·수신·검증·게시 시각을 구분합니다.
- 검토한 HTML과 확인서는 응답 테이블에 보존하며 원문 행의 response_sha로 연결합니다. 단일 pre 형식 외에 검토한 12월 15일 HTML과 바이트 해시가 일치할 때만 6개 블록 중 첫 발표문을 읽습니다. 이 판본의 issue는 원문 그대로 `USDL 26-1858`입니다. 응답자 수정에 관한 표 각주와 기술 설명만 이 판본의 정정 검사에서 제외합니다. 정정·보합·불명확한 형식은 보류합니다. 파싱 성공만으로 공개 시각이나 최초 수신을 증명하지 않습니다. PPI만 담은 조회는 부분 결과입니다.

#### 원발표 시각이 미상인 경우의 독립 보도 상한

별도 검토한 12월 15일 PPI 고정 원판본에 한해 복원 전용 대안을 지원합니다. 위의 정확한 공개 시각 승인 방식과 섞지 않습니다. 보도 제한 시각, 공식 사본이나 일정만으로는 상한을 정하지 않습니다.

- `bls_ppi.report`에는 독립 보도 원본의 비공개 절대 경로를 넣습니다. 현재 사용자 소유 UTF-8 파일로 최대 512,000바이트입니다. 별도 보관하며 경로와 기사 본문은 모델과 조회에 보내지 않습니다. `proof.published_at`은 null, `proof.received_at`은 실제 BLS 원문 수신 시각입니다.
- `proof.corroboration`에는 `kind=independent_report_v1`, `original_verified=true`, 별도 `evidence_id`, 독립 매체의 `url`(HTTPS, 쿼리 없음), 기사 원판의 `reported_at`, 실제 기사 수신 `received_at`, 기사 파일의 `source_sha256`, 검토자가 대조한 동일 `issue`, `period`, `value`를 넣습니다. 이 객체를 포함한 proof 전체를 다시 해시합니다.
- 검토자가 발행처 독립성, 원판 당시 본문과 보도 시각, 시간대·정밀도, 최초 수신 기록을 별도로 확인해야 합니다. 날짜만 있거나 예측·사후 편집·검색 발췌만 확인되면 승인하지 않습니다. 보도 시각은 원본에 그대로 있는 UTC ISO 분 또는 초 표기(끝에 Z)만 지원합니다. 11월 최종수요 PPI의 하락과 크기가 한 줄에 명시된 제한된 영문 형식만 허용합니다. 원문 형식이 다르면 임의 편집하지 않고 검토를 보류합니다.
- 분 표기는 다음 분 시작, 초 표기는 해당 초를 `known_by`로 둡니다. 두 수신 시각보다 늦거나 직전 마감 초과부터 cutoff 이하에 들지 않으면 제외합니다. `time_basis=independent_report_v1`인 복원 사실의 사건·공개 시각은 null로 유지합니다. 최초 관측·이용 가능 시각은 실제 원문 수신 시각이며 검증과 게시 시각을 소급하지 않습니다.

#### 미국 상무부 폴리실리콘 신청 절차 공고 이력

[GovInfo FR Doc 2026-24863](https://www.govinfo.gov/content/pkg/FR-2026-12-08/html/2026-24863.htm)의 검토된 원판 한 건만 받습니다. `pages.industry`에는 `{"gpo_solar":{"artifact":"…","receipt":"…","receipt_sha256":"…","reviewed":true}}` 한 건을 지정합니다. 승인 전에 원본 파일과 수신 영수증을 독립 대조합니다. 두 파일은 현재 사용자 전용 절대 경로에 보관합니다. 영수증은 url, request_at, received_at, http, size, sha256을 갖는 JSON이며 receipt_sha256은 그 파일의 바이트 해시입니다. 해시 일치는 발행처와 최초 수신의 독립 증명을 대체하지 않습니다.

미국 동부 12월 8일 발행일이 끝나는 2026-12-09 05:00 UTC를 복원 상한으로 사용합니다. 접수 시각을 공개 시각으로 쓰지 않습니다. 사건·공개 시각은 null로 두고 원문 수신·검증·게시 시각을 따로 기록합니다. 원본은 비공개 파일로 유지하고 응답에는 영수증과 SUMMARY 및 태양광 관련 원문 발췌 두 곳의 바이트 범위를 저장합니다. 해당 판본에 고정된 한국어 문장은 신청 절차와 승인 조건만 설명합니다.

수집은 backfill, industry 단독, symbols=["010060"], target_date=2026-12-09, cutoff_at=2026-12-09T15:30:00+09:00으로 제한합니다. 종목은 기존 산업 조회 연결에만 사용합니다. SECTOR.SOLAR 이력 한 건만 게시 대상으로 삼으며 Luna 승인·예산 검사를 유지합니다. 이후 세션에서 `/api/intelligence/read?symbol=010060&origin=reconstructed&track=historical&from=2026-12-09&as_of=2026-12-16T08:30:00%2B09:00&format=markdown`으로 조회할 수 있습니다. 당일 상세·기업 실적·승인 결과·실시간 근거로 사용하지 않습니다.

#### OCI홀딩스 기준일 공고의 사실 복원

[회사 전자공고 79](https://www.oci-holdings.co.kr/ir/disclosure/79)의 본문 공고일과 공식 목록 등록일을 대조하고 [KRX 본문](https://kind.krx.co.kr/external/2026/12/09/000746/20261209002242/91444.htm)과 일치하는 기준일 및 배당 실시 여부·금액 미정만 복원합니다. 회사 공고일인 12월 10일이 끝나는 2026-12-11 00:00 KST가 이 두 사실의 보수적 상한입니다. KRX 공개시각, 이사회 결의시각, 실제 배당 결과는 복원하지 않습니다. 당시 HTML과 현재 원문의 바이트 동일성은 미확인입니다.

서버 계획은 회사 단독 backfill, symbols=["010060"], target_date=2026-12-11, cutoff_at=2026-12-11T15:30:00+09:00, pages.company=[{"oci_notice":{"reviewed":true,"files":{…}}}]입니다. 독립 검토한 사용자 전용 파일의 절대 경로를 지정합니다. viewer, kind, notice는 각각 KRX 뷰어·본문과 회사 상세 원본이며 각 이름에 _meta를 붙인 파일은 해당 전송 기록입니다. locator와 listing은 KRX 경로 응답과 회사 목록 원본이며 각각 _start, _end, _url, _transport, _exit 파일이 필요합니다. 역할별 SHA256을 담은 객체의 digest가 고정값과 일치해야 합니다. 파일 내용이나 경로를 HTTP로 받지 않습니다.

상세 전송 기록의 단일 시각은 완료 시각으로 확인되지 않아 원형 그대로 보존합니다. first_seen_at은 어댑터가 검증한 자료 묶음을 처음 확인한 시각이며 published_at은 null입니다. 시각대 없는 등록 시각을 사용하지 않습니다. 기존 모델·예산 검사를 거친 이력은 이후 세션에서 origin=reconstructed, track=historical, from=2026-12-11로 조회합니다. 당일 상세와 실시간 근거에서 제외합니다.

#### 연준 G.17 2026년 11월 산업생산 잠정치 복원

서버 계획의 `pages.macro`에 `{"fed_g17":{"directory":"…","reviewed":true}}` 한 건만 지정합니다. 사용자 전용 절대 경로에 [연준 발표문](https://www.federalreserve.gov/releases/g17/20261216/default.htm)과 [공개 피드](https://www.federalreserve.gov/feeds/g17.xml)의 원본 및 영수증을 각각 release.raw, feed.raw, release.meta, feed.meta로 보관합니다. 파일 이름별 SHA256 묶음의 고정 해시를 검증하며 재요청하지 않습니다. 영수증 세 줄은 UTC 요청 시각, HTTP 상태와 URL, UTC 수신 완료 시각입니다.

공개 피드 3993번의 자료 제공 확인 문구와 해당 발표문 링크, 수치, 발행자, 일치하는 두 시각을 대조합니다. 2026-12-16 23:15 KST를 복원용 공개 확인 상한으로 사용합니다. 발표문 게시 시각은 null입니다. 원문 수신 완료와 피드까지 확보한 시각은 각각 first_seen_at과 available_at에 보존합니다. 원래 나노초 기록을 유지하고 DB 비교에는 마이크로초로 올림합니다. 이전 달 수정치와 실시간 근거는 제외합니다.

2026-12-17 macro 단독 backfill에 허용합니다. 같은 보관본에 이미 검증된 DGS2가 있으면 010060의 08:30 KST 요청에서만 sources=["fred","macro"]로 묶을 수 있습니다. pages.fred에는 12월 15일 관측·16일 빈티지의 기존 pct 페이지 한 건을 그대로 사용합니다. 응답 해시·실제 수신·공개시각·검토 ID가 기존 원장과 일치해야 합니다. 원래 검토 요청과 다른 멱등키를 쓰고 동일 조합의 재요청에는 같은 키를 유지합니다. 기존 요약 모델 승인과 예산 검사가 적용됩니다. 장전 08:30 요청 결과는 `/api/intelligence/read?symbol=010060&origin=reconstructed&track=daily_detailed&as_of=2026-12-17T08:30:00%2B09:00&format=markdown`에서 확인합니다. 이 한 건으로 전체 시장·산업·회사 자료가 충족되지는 않습니다.

### 검토한 공식 HTML 한 문단의 복원

기본값은 미승인입니다. `macro` 단독 `backfill`에서만 서버 계획의 `pages.macro` 한 항목에 `publisher_archive` 객체로 `directory`(전용 절대 경로), `proof_id`, `pin`을 지정합니다. 새 격리 DB의 초기 설정 `publisher_archives[proof_id]`에 검토자가 승인한 `url`, `authority`, `pin`이 있어야 합니다. 요청자가 파일 경로나 근거를 보낼 수 없습니다.

승인 전에 검토자가 발행처 HTTPS 수신 경로와 원문, 독립 보관기관의 시각 인증과 해당 버전, 문단 전체의 가시성·의미를 확인합니다. 프로그램은 이 검토 결과를 고정하며 외부 기관의 서명 검증이나 인증을 수행하지 않습니다. 게시 메타데이터만으로 승인하거나 누락된 영수증을 재작성하지 않습니다. `pin`은 아래 소유자 전용 파일 4개의 이름을 키, 바이트 SHA256 소문자 문자열을 값으로 한 객체의 `mi_service.store.digest`입니다.

- `source.html`은 UTF-8 원문입니다. head의 단일 canonical 링크와 단일 schema.org JSON-LD Article 또는 NewsArticle의 URL, 게시·수정 시각을 대조합니다. 그래프형 메타데이터와 복합 문단은 지원하지 않습니다.
- `receipt.json`에는 `url`, `status`(200), `received`, `sha256`을 보존합니다.
- `witness.json`에는 같은 `url`, `sha256`, `archive_id`(proof_id), `authority`, `archived_at`을 보존합니다. 당시 같은 바이트를 보관했다는 독립 증명이 필요합니다.
- `document.json`은 기존 검토 발췌 형식입니다. GLOBAL에 속하는 단일 사실과 원문에 한 번 등장하는 속성 없는 `<p>`의 전체 평문을 사용합니다. 수치·단위·주체 검사는 그대로 적용합니다.

직전 장 마감 이후 게시되어야 합니다. `datePublished ≤ dateModified ≤ archived_at ≤ cutoff < received`를 시간대와 함께 검사합니다. 해당 버전의 `published_at`은 `dateModified`이고 원래 게시 시각도 보존합니다. 복원 조회와 요약은 `archived_at`부터 허용합니다. 실제 수신과 검토·요약 완료를 소급하지 않습니다. 파일이 검증돼도 발췌 검증에서 탈락하면 페이지를 격리하고 요약을 호출하지 않습니다. 시험 예시는 `mi_service/tests/test_dbv1_publisher.py`에 있습니다.

### WSL 장전 입력과 보관 자료 연결

기존 서비스와 독립된 포트 및 새 전용 DB를 사용합니다. `--reference-root`는 기존 보관 DB의 읽기 전용 루트입니다. 두 DB의 lane이 일치해야 합니다. 기본 live 조회는 계속 수신·게시·저장 시각을 검사합니다. `--reference`는 판단 불가 참고 자료를 별도로 조회합니다. 거시·기업 본문은 `origin=reference`로 조회하며 저장 시각까지 확인하고 원본 링크와 인증 정보는 내보내지 않습니다. KIS 시장·패턴은 `origin=receipt`로 조회합니다. 보관 일봉은 실제 수신 및 적재 이후에만 보입니다. 과거 입력에 소급하지 않습니다.

서버는 서로 다른 PRISM_DB_READER와 PRISM_DB_WRITER로 시작합니다. 읽기 클라이언트에는 reader만, 업데이트와 상태 확인에는 writer만 전달합니다. 원본 응답은 새 폴더에 저장하며 실패 본문도 보존합니다.

```sh
python3 -B -m mi_service.dbv1 serve --root "$ROOT" --port 18787 --reference-root "$LEGACY" --plan "$PLAN"
python3 -B -m tools.agent_db update "$REQUEST"
python3 -B -m tools.agent_db status "$RUN_ID"
python3 -B -m tools.agent_db inputs "$OUTPUT" --from 2026-12-01 --reference
```

KIS 수신본 갱신은 별도 네트워크 호출 없이 기존 [수신 검증](PATTERN.md)의 고정된 해시를 재검증합니다. 비공개 계획의 request는 mode=backfill, sources=["kis"], symbols=["010060"], target_date와 UTC 마이크로초 cutoff_at으로 고정합니다. pages는 빈 객체, max_units와 max_requests는 0입니다. receipt_batch에는 directory(보관 경로)와 pages(페이지 번호 배열)를 지정합니다. HTTP 본문은 request에 idempotency_key만 추가합니다. 새 자료는 검증된 해시와 새 계획이 필요합니다. 요청자가 경로나 원문을 지정할 수 없습니다. 실행 결과에서 receipts의 inserted, duplicates, quarantined와 상태를 확인합니다. 202는 접수만 의미합니다. 한 페이지라도 검증에 실패하면 배치 전체를 되돌립니다. 종목 이벤트 표시 02는 격리하며 부분 처리로 보고합니다.

### WSL 거시·OCI 본문 갱신

[Codex용 API 사용법](Usage.md)에 수집·조회·장애 대응 순서를 정리했습니다.

WSL 안의 전용 비공개 폴더를 STATE로 지정합니다. 기존 로컬 archive를 mi_service.store.backup으로 복사하고 원본과 대조한 뒤 서버의 --reference-root를 "$STATE/reference"로 지정합니다. DB1 가격 저장소와 분리합니다. 수집기는 Node 22와 pandas_market_calendars가 설치된 Python을 사용합니다. 수집 프로세스에만 FRED_API_KEY와 PERPLEXITY_API_KEY를 전달합니다. 조회 검증에는 PRISM_DB_READER만 사용합니다.

```sh
python -B -m tools.refresh_agent_references collect --state "$STATE" --node "$NODE"
python -B -m tools.refresh_agent_references verify --state "$STATE" --port 18787
```

한국 시간 평일 08:10에 수집하고 08:35에 검증합니다. 거래소 휴장일은 건너뜁니다. 자동 실행은 각각 08:30과 08:40부터 거부합니다. 날짜를 직접 지정하면 시간 제한을 적용하지 않으며 과거 날짜 수집은 사후 복원으로 저장합니다. 날짜별로 거시와 기업 각각 한 번만 검색을 요청합니다. jobs에 유료 요청 전 .claim, 성공 응답 .response, 파싱 결과 .json을 남깁니다. 중단된 요청에 .json이 없으면 실제 과금과 응답을 먼저 확인합니다. 저장된 .json은 추가 호출 없이 재사용합니다.

검증기는 당일 로컬 저장 ID와 API의 JSON을 대조하고 거시 세 항목과 기업 네 항목, Markdown의 두 제목을 확인합니다. 누락은 실패로 보고합니다. 보관 본문은 실제 저장 이후의 reference 조회에만 표시합니다. KIS 거래일 범위와 독립적이며 실시간 판단, 모의 주문, 외부 DB 동기화는 실행하지 않습니다.
