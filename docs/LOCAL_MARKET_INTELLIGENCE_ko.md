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

## 수집기 실행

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

## PC 전환 리허설과 운영 확인 순서

1. PC에 Node 24, Python 가상환경, Bash와 util-linux의 flock을 준비한다. Python 환경에는 기존 워크플로와 같은 `pandas-market-calendars==5.3.1.2`를 설치한다. 서버와 예약 작업은 같은 계정과 절대경로의 저장소를 사용한다.
2. 빈 비공개 디렉터리에서 다음 명령을 실행한다. psql 연결은 기존 읽기 계정의 libpq 서비스 설정 또는 환경변수를 사용한다. SOURCE_OWNER는 옮길 시뮬레이션 소유자 한 명의 기존 ID다. SQL은 일관된 읽기 전용 트랜잭션에서 시황·분봉·종가·시뮬레이션 7개 테이블을 JSON 배열로 내보낸다. 빈 테이블도 파일이 필요하다. psql 종료 코드가 0일 때만 다음 단계로 진행한다.

   ```sh
   umask 077
   psql -X -v source_owner="$SOURCE_OWNER" -f "$REPO/tools/export_local_snapshot.sql"
   export PRISM_STORAGE_ROOT="$(node "$REPO/tools/stage_local_export.mjs" "$PWD" "$STAGING_PARENT" "$SOURCE_OWNER")"
   test -n "$PRISM_STORAGE_ROOT" && node "$REPO/server/local-dashboard.mjs"
   ```

3. 이관 도구는 새 디렉터리를 만들고 각 테이블의 행 수·복합키·전체 JSON을 대조한다. 선택한 소유자의 실행만 로컬 ID로 연결하며 즐겨찾기, 결과, 분봉 참조는 보존한다. 원본 JSON을 보관한다. PC에서 최신·과거 시황의 날짜와 내용, 시뮬레이션 목록·상세·즐겨찾기와 분봉 차트를 원본과 대조하고 서버 재시작 후 다시 조회한다.
4. 예약 등록 전에 PC의 실제 실행 계정으로 아래 두 모드를 점검한다. PRISM_PYTHON에는 가상환경 Python 절대경로를 지정한다. 거래일에는 실행할 명령을 출력하고 휴장일에는 종료한다. 실제 수집은 FRED_API_KEY와 PERPLEXITY_API_KEY 및 공급자 연결을 사용한다.

   ```sh
   PRISM_SCHEDULE_DRY_RUN=1 tools/local_market_schedule.sh primary
   PRISM_SCHEDULE_DRY_RUN=1 tools/local_market_schedule.sh late
   ```

5. 운영 전환 시각을 정한 뒤 마지막 원본 스냅샷으로 2~3단계를 반복한다. 기존 시황 수집의 마지막 성공 시각을 기록하고 다음 실행부터 한 곳에서만 수집한다. Linux 또는 WSL의 예약 실행 환경에서 KST 08:50에 primary, 09:10에 late를 지정한다. UTC 스케줄러에서는 각각 전날 23:50, 당일 00:10이다. 부팅 후 자동 시작, 절전 복귀, PATH, 저장 경로, 키 주입, 종료 코드와 로그를 실제 예약 계정에서 확인한다. 첫 거래일의 수집 시각·중복 여부·재시작 후 조회를 확인한다. 20시 배포는 별도 예약이다.
6. 복구 시 로컬 예약과 쓰기를 먼저 멈추고 SQLite 온라인 백업 또는 서버 종료 후 백업을 보관한다. 전환 이후 로컬에만 생긴 기록을 식별한 뒤 기존 수집을 재개한다. WAL 사용 중인 서버에서 sqlite 파일 하나만 복사하면 최근 커밋이 누락될 수 있다.
