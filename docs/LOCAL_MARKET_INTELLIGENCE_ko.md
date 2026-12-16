# 로컬 Market Intelligence 및 Agent Decision

Market Intelligence, Agent Decision, 주문 계획, 분봉 데이터, 시뮬레이션 기록은 로컬 Node 서버와 SQLite를 사용합니다. 이 화면은 Netlify 함수나 Supabase에 요청하지 않습니다.

## 독립 시황 화면의 관리 실행

공용 시황 리더가 포함된 버전에서만 사용합니다. 두 대시보드의 서비스 환경 파일과 별도 릴리스 관리자 실행 환경에 같은 `PRISM_MI_PORT`와 `PRISM_MI_LANE=archive`를 함께 지정합니다. 포트는 실제 확인한 127.0.0.1 서비스의 1~65535 사이 십진수이며 앞자리 0, 공백, 대시보드 자체 포트를 허용하지 않습니다. 자정 실행도 같은 설정을 새 대시보드에 전달합니다. 수집기 설정과 키는 공유하지 않습니다.

두 변수 모두 없으면 관리 실행기는 기존 실행 방식을 유지합니다. 독립 리더 화면은 미설정 시 이용 불가입니다. 한쪽만 있거나 값이 잘못되면 관리 실행을 거부합니다. 시황 연결 확인은 일반 상태 점검과 별도로 `/api/gui/v1/snapshot?view=market-intelligence&ticker=010060&series=1d` 응답의 archive, pit, 날짜, 출처와 차트를 대조합니다. 아래 저장 위치는 기존 앱 데이터용입니다.

## 저장 위치

기본 저장 위치는 `/workspace/scratch/prism/4_local_database/prism.sqlite`입니다. `PRISM_STORAGE_ROOT`로 다른 저장소를 지정할 수 있습니다. SQLite 파일은 사용자 전용 권한으로 생성됩니다.

처음 실행한 로컬 저장소에는 기본 종목 수집 설정만 들어 있습니다. 이전 원격 데이터는 자동 복사하지 않습니다. GitHub Actions 실행에서 받은 `prism.sqlite` 스냅샷을 반영하려면 서버를 종료한 뒤 파일을 `4_local_database/prism.sqlite`에 놓고 다시 시작합니다.

```bash
export PRISM_STORAGE_ROOT=/workspace/scratch/prism
```

## 로컬 화면 실행

```bash
node server/local-dashboard.mjs
```

기본 주소는 `http://127.0.0.1:8283`입니다. 포트는 `PRISM_LOCAL_PORT`로 바꿀 수 있습니다. 서버는 loopback 주소에서만 열려 다른 장치나 외부 사용자가 직접 접속할 수 없습니다.

Policy Lab의 **분봉 데이터** 메뉴에서 검증된 분봉 JSON을 가져와 로컬 SQLite에 저장할 수 있습니다. Market Intelligence 및 Agent Decision 탭은 같은 로컬 저장소에서 기록을 읽습니다. 화면에서 AI 판단을 새로 생성하려면 `OPENAI_API_KEY`가 필요합니다.

## LC04 로컬 장전 수집 후보

기본값은 꺼짐입니다. 테스트의 모의 응답은 임시 DB에서 실측 자료의 저장·표시 형식을 검증합니다. 운영 관측이나 서비스 등록을 의미하지 않습니다.

### 활성화 전 확인

- [로컬 릴리스 관리자](LOCAL_RELEASE_DEPLOYMENT_ko.md)와 활성 릴리스 양쪽의 커밋을 확인합니다. 관리자 자체도 이 변경이 포함된 버전이어야 합니다. 이전 관리자에서 대시보드만 업데이트하면 수집기가 시작되지 않습니다.
- 서비스 계정의 Node.js 22에서 `node:sqlite`를 확인합니다. `PRISM_MI_PYTHON`은 `pandas-market-calendars==5.3.1.2`와 서울 시간대를 사용할 수 있는 Python 실행 파일의 절대 경로입니다. 같은 계정에서 `tools/market_intelligence_calendar.py`의 해당일 국내장과 직전 미국장 마감 시각을 확인합니다.
- `PRISM_STORAGE_ROOT` 아래 `4_local_database/prism.sqlite`의 경로와 쓰기 권한, OCI홀딩스(010060) 구독, 루프백 대시보드, PC 시각과 절전 설정을 확인합니다. 같은 DB·종목·시간에 다른 수집 예약이 있으면 활성화를 보류합니다. 기존 08:50과 09:10 작업은 그대로 둡니다.
- 별도 활성화 시 관리자 환경에서만 `PRISM_LOCAL_MI_ENABLED=1`을 지정합니다. 공급자 설정 이름은 `FRED_API_KEY`, `DART_API_KEY`, `DART_CORP_CODE_010060`, `PERPLEXITY_API_KEY`입니다. 값은 명령행·로그에 넣지 않습니다. 대시보드·빌드·달력 프로세스에는 전달하지 않습니다.
- 진입점은 `node deploy/local-release-manager.mjs`입니다. 작업자를 따로 예약하지 않습니다. 검증된 활성 버전의 루프백 응답 확인 후 수집기 한 개를 시작합니다. 교체·종료 시 함께 중지합니다. 프로세스가 종료되면 관리자가 다음 상태 확인 때 복구합니다.

### 판정 및 복구

**운영 활성화를 보류합니다.** 서울 거래일 예약은 08:00:00.000입니다. 기본값은 꺼짐입니다. 관리자의 `PRISM_MI_DISPATCH_TOLERANCE_MS`는 `0`(기본) 또는 `1000`만 허용합니다. 허용값만으로 수집을 켤 수 없습니다. 별도 승인 전에는 실제 PC에서 서비스 계정·시계·달력·저장소와 모의 요청을 사용한 관리자 시작·재시작을 확인해야 합니다. 시험용 기호로 생성한 기록은 일반 조회에서 제외합니다. 운영 실행권에 저장한 허용값과 재시작 설정이 다르면 재호출이나 덮어쓰기 없이 `timing_mismatch`로 중지합니다.

- 달력·설정을 먼저 확인하고 07:59:55.000부터 실행권과 두 잠금을 한 SQLite 트랜잭션으로 확보합니다. 중단되면 실행권을 재사용해 공급자를 다시 호출하지 않습니다.
- FRED·OpenDART·Perplexity 각각의 첫 호출은 08:00:00.000부터 설정한 지연 이내여야 합니다. 최대 허용 시각은 08:00:01.000입니다. 잠금 이후 URL과 요청 종류를 확인하고 실제 `fetch` 인계 직전에 시각을 잽니다. 서로의 응답을 기다리지 않습니다. FRED 나머지 8개 지표는 각각 한 번만 08:15:00.000 이하에 요청할 수 있습니다. 조기 요청, 호출 중복, 마감 초과는 차단합니다.
- 원본은 서울 시각 08:15:00.000까지, 두 게시 자료와 해시는 08:50:00.000 전에 SQLite 커밋이 완료되어야 합니다. 원본에는 공급자별 실행 기록의 해시를 연결합니다. 최초 저장 원본과 이번 수신 기록은 각각 해시로 확인합니다. 같은 원본을 다시 받으면 최초 저장 시각이 이번 수신보다 이를 수 있습니다.
- 각 커밋이 성공한 뒤 작업자가 시각을 읽고 별도 트랜잭션에서 대상 해시와 완료 시각을 `prism_mi_local_completions`에 남깁니다. 게시 확인 기록의 커밋까지 끝나야 별도 읽기 연결에서 `readLiveEvidence`가 두 확인 기록과 원본·게시 해시를 함께 검증할 수 있습니다. 이 읽기가 끝난 뒤 잰 시각이 08:50 미만일 때만 현재 판단 입력을 반환합니다. 공급자가 밀리초보다 정밀한 시각을 보내면 변환 전에 거부합니다.
- 현재 읽기는 감사 기록 없이도 가능합니다. 작업자는 이 읽기의 시각과 게시 해시를 `prism_mi_local_reads`에 보관합니다. 감사 기록의 저장 시각과 실제 읽기 시각은 다를 수 있습니다. 일반 조회와 과거 재생에는 해당 읽기 증거가 필요합니다. 저장 중 중단되면 재시작으로 증거를 만들지 않습니다. 장비의 시계와 로컬 원장을 신뢰하는 조건이며 별도 외부 시각 인증은 없습니다.
- 원본 확인을 마친 뒤 게시 자료가 `staged`에 머물면 마감 전 재검증할 수 있습니다. 본체 커밋과 확인 기록 사이에 중단되거나 마감을 넘기면 원장의 `published` 값만으로 공개하지 않습니다. 확인 기록이 없는 과거 자료도 사후 보정하지 않으며 공급자를 다시 호출하지 않습니다.
- 저장 실행을 열 때 판단과 주문 계획을 재검증합니다. 과거 복원에 사용한 실측 자료도 포함합니다. 체결 기록은 그대로 둡니다. Point B는 각 자료의 수신 시각을 원본 생성 시각과 비교합니다. 게시 자료의 이용 가능 시각은 원본 패킷에 연결된 판단과 계획의 공통 기준 시각과 비교합니다. 새 로컬 실측 판단과 계획에 원본·패킷 식별자와 패킷 해시를 저장합니다. 과거 누락 기록을 채우지 않습니다. 일반 판단과 Point B 전용 판단은 요청문이 다릅니다. 같은 원본 사용을 확인해도 두 모델 요청이 동일하다는 뜻은 아닙니다. 전용 응답의 자동 수집과 출처 증명 발급은 이번 범위에 없습니다.
- 대시보드, 의사결정과 주문 계획 조회, 원본 내보내기, 모의투자와 재생은 로컬 원장과 함께 검증합니다. 충돌·미게시·잘못된 출처를 수신 시각이나 이전 실행의 복사본으로 대체하지 않습니다. 게시 정보가 없는 기존 일반 기업 보고서만 수집 시각을 사용합니다.

#### 2026-12-15 완료 기록 도입 전 오프라인 검증

기준 `f99065c7d56d1603ceb38cbf7da216c016678ed7`의 이전 측정에서는 기상 후 실행권 저장에 1~14ms가 걸려 30회 모두 정시 조건을 충족하지 못했습니다. 수정 전 추가 시험에서도 14ms 시작 거부와 원본 변조 후 실측 노출을 재현했습니다.

WSL2, Node.js 22.24.0, 힙 한도 256MiB, 단일 작업자에서 실제 임시 SQLite 파일 30개에 대해 매회 40ms 뒤를 모의 08시로 잡고 실제 대기·잠금·모의 응답·게시까지 실행했습니다. 최종 30/30회 게시, 첫 호출 90건의 지연은 1ms 해상도에서 모두 0ms였습니다. 앞선 개발 시험에서는 최대 2ms였습니다. 실제 통신 지연을 측정하지 않았습니다.

```bash
LC04_IN_PROCESS=1 timeout 30s node --max-old-space-size=256 --test --test-concurrency=1 --experimental-test-isolation=none tests/local-market-intelligence-worker.test.mjs
```

- 작업자 20건, 원본 9건, 의사결정 7건, 주문 계획 9건, 로컬 일지 9건, 모의투자 5건, 시황 12건, Point B 연결 4건 및 판단 28건으로 선별 103건이 통과했습니다. 디스크 잠금 완료 직후 10분 지연, 공급자별 첫 요청과 후속 요청, 두 마감 경과, 미게시 재시작, 원본 변조, 기존 모의투자 복사본을 검사했습니다.
- 샌드박스가 루프백 포트와 자식 프로세스 출력 파이프를 차단했습니다. 작업자 HTTP 검사는 소켓 없이 같은 처리기와 화면 렌더러를 호출했습니다. 모의투자 재시작 1건은 표준 출력을 임시 파일로 수집해 통과했습니다. Point B 연결 4건은 초기 실패 후 선별 집계에서 제외했습니다. 모의투자 1건과 연결 4건의 실패는 기준 커밋에서도 재현했습니다.
- 남은 위험은 마지막 커밋 직전 검사 이후 디스크 동기화 지연, 대형 응답에서 마지막 쓰기 시간 초과, 운영 PC의 절전·시각 오차입니다. 마지막 커밋의 물리적 완료 시각은 보증하지 않습니다. 실제 PC, 서비스 재시작, 실제 공급자, 첫 거래일, PR 및 CI는 미검증입니다.

관리자와 저장소에는 서로 겹치지 않는 절대 경로를 사용합니다. 실제 경로가 코드 디렉터리와 겹치거나 DB 디렉터리·파일이 링크라면 시작하지 않습니다. 달력의 휴장일 판정은 기존 XKRX·NYSE 달력에 맡기며 미국장 날짜가 주말이거나 뉴욕 현지 마감일과 다르면 요청하지 않습니다.

외부 요청 전에 `prism_mi_local_intake`에 거래일·종목·08시 실행권과 원본 실행 ID를 기록합니다. FRED 지표 9개, OpenDART 공시 목록(정상 빈 결과 허용), Perplexity 검색 근거가 필요합니다. 검색 결과 링크는 열지 않습니다. AI 요약, 주문, 메시지 발송, KRX 예상체결 자료는 사용하지 않습니다.

- 작업자 반환값이 `published`이면 지표·기업 자료와 완료 기록 및 읽기 증거가 저장됐습니다. 실행권의 상태만으로 성공을 판정하지 않습니다. `/api/market-intelligence?ticker=010060&date=YYYY-MM-DD`와 같은 경로의 `asOf` 조회에서 출처, 스냅샷 해시, 실행 ID와 수신 시각을 대조합니다. `asOf`는 날짜 대신 시간대가 있는 시각을 URL 인코딩해 전달합니다. 두 자료 모두 게시 시각인 `available_at` 전에는 보이지 않습니다.
- `claimed` 또는 `staged`만 남으면 호출 여부가 불확실합니다. 재시작 시 기존 실행 ID에 연결된 유효한 스냅샷만 08:50 미만에 복구합니다. 복구 시점보다 일찍 공개된 것으로 처리하지 않습니다. 이미 저장된 같은 결과는 `already_run`입니다.
- `invalid_timing`, `timing_mismatch`, `failed`, `unconfirmed`, `conflict`, `expired`는 성공으로 집계하지 않습니다. 조회 시 원본과 두 게시 자료를 함께 검증합니다. 수신 기록 해시가 없는 구버전 자료와 충돌한 자료는 실측으로 표시하지 않습니다. 같은 날 외부 재요청이나 덮어쓰기를 하지 않습니다. 실행권을 삭제하지 말고 원본 실행·버전·수신 기록과 해시를 대조합니다.
- 중지할 때는 관리자 환경에서 활성화 설정을 제거하고 관리자를 재시작합니다. DB와 기존 예약은 보존합니다. 첫 실제 거래일의 수집 성공과 대시보드 표시 확인은 별도로 기록합니다.

## 수동 수집기 실행

위 장전 작업자와 같은 저장소에서 중복 실행하지 않습니다.

Market Intelligence 수집에는 제공자 키가 필요합니다. 키는 셸 환경변수나 개인 `.env` 로더로 설정하고 저장소에 커밋하지 않습니다.

```bash
export PRISM_STORAGE_ROOT=/workspace/scratch/prism
export FRED_API_KEY=...
export PERPLEXITY_API_KEY=...
export OPENAI_API_KEY=...
python tools/market_intelligence_calendar.py > /tmp/prism-market-sessions.json
node tools/collect_market_intelligence_macro.mjs /tmp/prism-market-sessions.json --allow-late
node tools/collect_market_intelligence.mjs --allow-late
node tools/collect_market_intelligence_closes.mjs
node tools/agent_daily_decisions.mjs /tmp/prism-market-sessions.json
```

GitHub Actions의 Market Intelligence 작업도 SQLite 캐시와 실행 산출물을 사용하며 Supabase 자격 증명을 요구하지 않습니다. Actions 산출물은 사용자가 내려받아 로컬 보관소로 가져올 수 있습니다.

## API 및 접근 범위

브라우저는 `/api/market-intelligence`, `/api/agent-decisions`, `/api/agent-order-plans`, `/api/agent-policy-reviews`, `/api/minute-dataset`, `/api/simulation-runs`를 사용합니다. API는 로컬 서버의 loopback 경계 안에서만 제공됩니다. 외부 네트워크에 공개하려면 인증을 추가한 별도 배포 구성이 필요합니다.
