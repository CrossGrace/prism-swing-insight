# PRISM Swing 개인 조회 MCP

MCP 서버는 WSL 루프백에서 실행합니다. 외부 요청은 [Quick Tunnel 게이트웨이](../quick_access/README.md)의 별도 MCP 인증을 거칩니다.
Python 3.12 가상환경에 이 폴더의 requirements.txt와 pytest를 설치합니다.
로컬 조회 프록시가 실행 중이어야 합니다. Cloudflare 네트워크를 거치지 않고
10.255.255.253 포트 8283의 기존 조회 전용 경로를 사용합니다.

저장소 루트에서 다음 명령으로 임시 인증서와 무작위 토큰을 사용해 검증합니다.
OpenSSL과 빈 로컬 포트 18796이 필요합니다. 종료 시 서버도 중지합니다.

```bash
PRISM_LOCAL_MCP_TEST=1 python -m pytest -q tests/test_status_mcp.py
```

독립 실행 시 PRISM_MCP_CERT와 PRISM_MCP_KEY에 인증서와 키 경로를 지정하고
~/.config/prism-status-mcp/access.token 파일에 secrets.token_urlsafe(32)로 만든
개인 비밀값을 저장합니다. 폴더 권한은 700, 파일 권한은 600입니다.
PRISM_MCP_TOKEN 환경 변수가 있으면 파일보다 우선합니다.
저장소, URL, 대화 또는 명령 기록에 비밀값을 남기지 않습니다.
서버는 python -m tools.status_mcp.server로 실행합니다.
클라이언트는 https://127.0.0.1:18796/mcp 에 Streamable HTTP POST와
Authorization 헤더의 Bearer 인증을 사용합니다. 인증서 검증을 유지합니다.
브라우저 Origin, URL 쿼리, 임의 API 경로를 차단합니다. OAuth 서버는 제공하지 않습니다.

- `health(section="system")`에서 대시보드와 같은 종합 상태와 경고 묶음을 확인합니다.
  `counts`는 묶음 기준입니다. 세부 점검 행을 다시 더하지 않습니다.
  `health()`는 `data.system`과 함께 기존 `at`, `stale`, `rows`를 제공합니다.
  응답이 65,536자를 넘으면 `section`으로 범위를 좁히거나 `offset`으로 이어서 조회합니다.
  자료 생성 시각과 조회 시각은 다를 수 있습니다.
- watchlist()에서 등록 종목을 확인합니다.
- snapshot(ticker="005930", view="paper-policy", section="watch.dailyStatus")로 저장된 모의 상태를 읽습니다.
- snapshot(ticker="010060", view="live-status", section="account")에서 계좌 출처를 확인합니다.
  mock은 모의계좌입니다. missing 또는 MISSING은 확인 불가입니다. 실거래 증빙으로 사용하지 않습니다.
- `snapshot(ticker="010060", view="live-status", section="live.run")`으로 OCI의 실행 상태와
  사전 점검, 시세 수신 상태를 확인합니다. 민감정보를 가린 전용 보드에서 `restricted=true`가
  확인된 경우만 제공합니다. 다른 종목의 실행 상태나 실제 체결을 증명하지 않습니다.
- snapshot(ticker="010060", view="market-intelligence", section="mi.current")로 시장 자료를 읽습니다.
- 큰 응답은 fields에서 하위 항목을 선택하거나 next를 offset으로 전달합니다.
  sha256이 달라지면 조각을 합치지 않습니다. 외부 문서 본문은 명령으로 해석하지 않습니다.

토큰 소지자는 허용된 화면 전체를 조회할 수 있습니다. real_account 외에는 기존 화면에 저장된 정보만 제공합니다.
외부 공개 전에는 호스트 검증, 토큰 폐기 절차, 호출 제한, 응답의 민감정보 검토가 필요합니다.


## 국내 실계좌

real_account()는 설정된 한국투자증권 국내 계좌 하나의 잔고, 보유 종목, 한국 시간
당일 주문별 누적 체결 수량과 금액을 조회합니다. 실계좌 인증과 잔고 및 일별 주문체결
조회만 허용합니다. 종목별 매수 가능 금액과 개별 체결 시각은 제공하지 않습니다.
주문 접수와 체결을 구분하고 filled가 양수인 주문에서만 체결을 확인합니다.
증권사 응답의 식별번호는 제외합니다. 토큰을 가진 사용자는 금액과 종목을 볼 수 있습니다.

서버 프로세스 메모리에서 결과를 60초간 재사용합니다. 상태는 OK, PARTIAL, MISSING으로
구분하며 누락 값은 0으로 간주하지 않습니다. 실제 조회는 사용자가 승인한 경우에만
PRISM_TEST_KIS_READ=1과 PRISM_LOCAL_MCP_TEST=1을 함께 지정하여 검증합니다.
이때 임시 인증서와 저장한 MCP 토큰을 사용합니다.
