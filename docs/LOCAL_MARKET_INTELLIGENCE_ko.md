# 로컬 Market Intelligence 및 Agent Decision

Market Intelligence, Agent Decision, 주문 계획, 분봉 데이터, 시뮬레이션 기록은 로컬 Node 서버와 SQLite를 사용합니다. 이 화면은 Netlify 함수나 Supabase에 요청하지 않습니다.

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

서울 거래일 08:00:00.000에 작업을 시작해야 합니다. 운영체제 지연으로 1밀리초라도 늦으면 `missed_slot`입니다. 08:15까지의 생성 한도는 시작 유예가 아닙니다. 달력 오류나 휴장에는 요청하지 않습니다. 08시 직전에는 해당 날짜의 `waiting` 상태와 예정 시각을 확인합니다.

**정시 시작 미검증으로 활성화를 보류합니다.** 2026-12-15 Linux 샌드박스에서 Node.js 22.24.0, 힙 256 MiB, 단일 작업자로 임시 SQLite 하나에 서로 다른 모의 날짜 30개를 순차 측정했습니다. 매회 현재 시각에서 40밀리초 뒤를 목표로 `waitUntil`을 실행하고 실제 지연을 모의 08시 시각에 더해 `claimIntake`를 호출했습니다. 기상 지연은 30회 모두 0밀리초였지만 실행권 저장 직후 목표 대비 지연은 1밀리초 5회, 2밀리초 23회, 3밀리초 1회, 14밀리초 1회였습니다. 외부 요청은 없었습니다. 이 조건에서는 30회 모두 수집 시작 기준을 충족하지 못합니다. 실제 PC의 지연은 별도 측정이 필요합니다. 실행권 저장 뒤와 각 공급자 작업 시작 시에도 정시 여부를 검사합니다. 수신 시각은 실제 응답 시각으로 기록합니다.

관리자와 저장소에는 서로 겹치지 않는 절대 경로를 사용합니다. 실제 경로가 코드 디렉터리와 겹치거나 DB 디렉터리·파일이 링크라면 시작하지 않습니다. 달력의 휴장일 판정은 기존 XKRX·NYSE 달력에 맡기며 미국장 날짜가 주말이거나 뉴욕 현지 마감일과 다르면 요청하지 않습니다.

외부 요청 전에 `prism_mi_local_intake`에 거래일·종목·08시 실행권과 원본 실행 ID를 기록합니다. FRED 지표 9개, OpenDART 공시 목록(정상 빈 결과 허용), Perplexity 검색 근거가 필요합니다. 검색 결과 링크는 열지 않습니다. AI 요약, 주문, 메시지 발송, KRX 예상체결 자료는 사용하지 않습니다.

- `published`이면 지표·기업 자료와 완료 기록이 함께 저장됐습니다. `/api/market-intelligence?ticker=010060&date=YYYY-MM-DD`와 같은 경로의 `asOf` 조회에서 출처, 스냅샷 해시, 실행 ID와 수신 시각을 대조합니다. `asOf`는 날짜 대신 시간대가 있는 시각을 URL 인코딩해 전달합니다. 두 자료 모두 저장 준비 시각인 `available_at` 전에는 보이지 않습니다.
- `claimed`만 남으면 호출 여부가 불확실합니다. 재시작 시 기존 실행 ID에 연결된 유효한 스냅샷만 08:50 미만에 복구합니다. 복구 시점보다 일찍 공개된 것으로 처리하지 않습니다. 이미 저장된 같은 결과는 `already_run`입니다.
- `failed`, `unconfirmed`, `conflict`, `expired`는 성공으로 집계하지 않습니다. 조회 시 원본과 두 게시 자료를 함께 검증합니다. 수신 기록 해시가 없는 구버전 자료와 충돌한 자료는 실측으로 표시하지 않습니다. 같은 날 외부 재요청이나 덮어쓰기를 하지 않습니다. 실행권을 삭제하지 말고 원본 실행·버전·수신 기록과 해시를 대조합니다.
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
