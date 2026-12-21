# PRISM 외부 조회

이 서비스는 기존 WARP 경로를 유지하면서 별도 Quick Tunnel을 생성합니다.
Cloudflare가 HTTPS를 종료하며 URL은 터널을 새로 시작할 때 변경됩니다.
임시 터널이므로 주소의 지속성이나 가용성을 보장하지 않습니다.

- WSL 사용자 서비스 이름은 prism-quick-access입니다. 서버는 127.0.0.1의 18797 포트에만 바인딩합니다.
- 기존 MCP 가상환경과 로컬 인증서, cloudflared 실행 파일, 조회 전용 프록시가 필요합니다.
- 웹 토큰은 ~/.config/prism-quick/web.token에 보관합니다. MCP에는 별도의 기존 access.token을 사용합니다. 각 파일은 소유자 전용이며 서로 다른 32바이트 무작위 값을 URL 안전 형식으로 저장합니다.
- 웹은 HTTPS에서만 로그인하고 8시간 후 세션이 만료됩니다. 상태창의 로그아웃으로 세션을 폐기합니다. 조회 프록시에 GET만 전달합니다.
- MCP 경로는 /mcp입니다. Streamable HTTP와 Bearer 인증을 사용합니다. 허용된 도구는 health, watchlist, snapshot, real_account입니다. 계좌 정보가 포함될 수 있으므로 토큰을 채팅이나 URL에 붙여넣지 마십시오.
- 외부 경로 두 곳에서 비인증 요청 거부와 현재 서버의 응답을 확인한 뒤 ~/.config/prism-quick/url에 주소가 저장됩니다. 외부 점검은 계좌 조회를 호출하지 않습니다.
- 서비스 확인은 systemctl --user status prism-quick-access로 합니다. 외부 경로만 끄려면 systemctl --user disable --now prism-quick-access를 사용합니다. WARP와 로컬 MCP는 별도로 유지됩니다.
- 검증은 MCP 가상환경에서 python -m pytest --confcutdir=tests tests/test_quick_access.py 및 Node 22에서 node --test tests/gui-health.test.mjs로 실행합니다.
