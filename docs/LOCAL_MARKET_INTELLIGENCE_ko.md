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
