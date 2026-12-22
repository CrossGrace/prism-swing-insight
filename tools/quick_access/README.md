# PRISM 외부 조회

외부 접속은 웹과 MCP의 인증 토큰을 분리한 Cloudflare Quick Tunnel만 사용합니다.
[대시보드 릴리스](../../docs/LOCAL_RELEASE_DEPLOYMENT_ko.md)와 게이트웨이 서비스의 실행 버전은 독립적입니다.
웹은 인증 후 내부 프록시 `10.255.255.253:8283`를 통해 운영 원본 `127.0.0.1:8283`을 조회합니다. Stage 8284는 외부에 연결하지 않습니다.
현재 주소는 WSL에서 `~/.local/bin/prism-quick-url`로 확인합니다. 이 명령은 최근 연결 검사 결과를 사용합니다.
내부 조회 프록시는 GET 허용 목록을 검사합니다. 이 프록시를 직접 외부에 노출하지 마십시오.
Cloudflare가 HTTPS를 종료하며 URL은 터널을 새로 시작할 때 변경됩니다.
임시 터널이므로 주소의 지속성이나 가용성을 보장하지 않습니다.

- WSL 사용자 서비스 이름은 prism-quick-access입니다. 서버는 127.0.0.1의 18797 포트에만 바인딩합니다.
- 기존 MCP 가상환경과 로컬 인증서, cloudflared 실행 파일, 조회 전용 프록시가 필요합니다.
- 웹 토큰은 ~/.config/prism-quick/web.token에 보관합니다. MCP에는 별도의 기존 access.token을 사용합니다. 각 파일은 소유자 전용이며 서로 다른 32바이트 무작위 값을 URL 안전 형식으로 저장합니다.
- 웹은 HTTPS에서만 로그인하고 8시간 후 세션이 만료됩니다. 상태창의 로그아웃으로 세션을 폐기합니다. 조회 프록시에 GET만 전달합니다.
- MCP 경로는 /mcp입니다. Streamable HTTP와 Bearer 인증을 사용합니다. 허용된 도구는 health, watchlist, snapshot, real_account입니다. 계좌 정보가 포함될 수 있으므로 토큰을 채팅이나 URL에 붙여넣지 마십시오.
- 외부 경로 두 곳에서 비인증 요청 거부와 현재 서버의 응답을 확인한 뒤 ~/.config/prism-quick/url에 주소가 저장됩니다. 외부 점검은 계좌 조회를 호출하지 않습니다.
- 서비스 확인은 systemctl --user status prism-quick-access로 합니다. 외부 경로만 끄려면 systemctl --user disable --now prism-quick-access를 사용합니다. 로컬 MCP는 별도로 유지됩니다. 터널 상태 파일이 없으면 미확인으로 표시합니다.
- 검증은 MCP 가상환경에서 python -m pytest --confcutdir=tests tests/test_quick_access.py 및 Node 22에서 node --test tests/gui-health.test.mjs로 실행합니다.

감시 에이전트에는 [전용 감시 인증](../status_mcp/README.md#감시-전용-연결)만 제공합니다.
게이트웨이와 로컬 서버가 각각 권한을 검사하고, 일반 조회와 감시 요청은 각자 별도 도구 목록을 사용합니다.
감시용 파일 추가·교체 시 두 서비스에 같은 값이 적용되어야 합니다. Quick Tunnel을 다시 시작하면 외부 주소가 바뀔 수 있습니다.
