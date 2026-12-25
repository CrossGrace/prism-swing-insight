# PRISM 외부 조회

2026년 12월 23일 휴대폰 접속 확인 후 사용자 결정으로 Cloudflare Quick Tunnel 전체를 종료했습니다.
공개 웹과 외부 MCP 모두 비활성 상태를 유지합니다. 기존 통합 실행기와 MCP 전용 모드는 사용하지 않습니다.
배포나 복구 중에 이전 관문을 시작하거나 Funnel을 활성화하지 않습니다.

[대시보드 릴리스](../../docs/LOCAL_RELEASE_DEPLOYMENT_ko.md)와 게이트웨이 서비스의 실행 버전은 독립적입니다.
로그인한 Tailscale 웹은 운영 원본 `127.0.0.1:8283`을 그대로 보여 줍니다(2026년 12월 24일 사용자 결정). Stage 8284는 외부에 연결하지 않습니다.
웹 주소는 WSL에서 `~/.local/bin/prism-tailscale-url`로 확인합니다. 서비스 실행과 150초 이내의 HTTPS 점검 성공이 필요합니다.
보유 수량, 손익, 주문 상태, 당일 운용금과 저장된 예수금·평가금이 PC와 같게 나옵니다. 관문이 `X-Prism-Owner`를 붙여 조회하며, 새 화면 파일도 허용 목록을 따로 고치지 않고 표시합니다. MCP와 `prism-watch verify`가 쓰는 내부 프록시는 허용 목록이 따로 있으므로 새 화면 파일과 조회 주소를 [화면 문서](../../docs/GUI_PRODUCTION_ko.md)에 따라 추가합니다.
정책 변경, 평가금 갱신과 승인은 PC에서만 합니다. 관문은 화면 파일과 조회 API 7개(`snapshot`, `health`, `watchlist`, `pipelines`, `symbol-days`, `symbol-chart`, `policy-lab`)의 GET만 통과시키고 다른 API, 쓰기와 /mcp는 차단합니다.
내부 프록시 `10.255.255.253:8283`는 MCP가 사용하며 계좌 내역을 계속 숨깁니다.
웹 토큰과 8시간 세션, 로그아웃을 유지합니다. 세션은 관문의 메모리에만 있으므로 관문을 재시작하면 휴대폰에서 다시 로그인합니다.
브라우저가 gzip을 받을 수 있으면 1KB가 넘는 HTML, CSS, JS, JSON, SVG의 정상 응답만 압축합니다. 내용, 보안 헤더, 저장 금지와 차단 규칙은 압축하지 않을 때와 같습니다.
일반·감시 MCP는 [로컬 인증 방식](../status_mcp/README.md)으로만 사용합니다.

## 점검과 복구

- 장중에는 설치·재시작하지 않습니다. 운영 대시보드 폴더와 DB, 토큰, 매매·승인 설정은 변경하지 않습니다.
- 사용자 서비스 `prism-tailscale-web`은 `~/.local/share/prism-tailscale-web/current`에서 실행됩니다. Tailscale Serve HTTPS 443만 `127.0.0.1:18798`에 연결합니다. Serve 설정과 실행 링크의 실제 대상을 변경 전에 확인합니다.
- Serve 전달 IP, 계정, HTTPS와 정확한 호스트를 검사합니다. `tailscale-web.json`은 IP에 연결해 인증서 이름, 헤더 교체, 웹 API 401 및 MCP 404와 현재 관문의 응답 증명을 점검한 결과입니다. `quick.json`과 이전 공개 주소는 사용하지 않습니다.
- 장애 시 운영 원본, 웹 관문, 인증서, 휴대폰 순으로 확인합니다. 마지막으로 검증된 웹 관문 링크 및 설정만 복원하고 해당 서비스만 재시작합니다. 판단할 수 없는 상태는 미확인으로 남깁니다.
- 휴대폰에서 Wi-Fi를 끄고 로그인, 조회 범위, 로그아웃, Tailscale 연결 해제 후 차단을 확인합니다. 주소와 인증값은 기록하지 않습니다.
- MCP 가상환경에서 `python -m pytest --confcutdir=tests tests/test_tailscale_web.py tests/test_quick_access.py tests/test_swing_monitor.py` 및 Node 22로 `node --test tests/gui-health.test.mjs`를 실행합니다.
