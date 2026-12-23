# PRISM 외부 조회

병행 중에는 기존 Quick Tunnel(웹 및 MCP)을 유지합니다. 휴대폰 LTE 확인 후에는 웹은 Tailscale Serve, MCP는 Quick Tunnel로 분리합니다.
[대시보드 릴리스](../../docs/LOCAL_RELEASE_DEPLOYMENT_ko.md)와 게이트웨이 서비스의 실행 버전은 독립적입니다.
웹은 인증 후 내부 프록시 `10.255.255.253:8283`를 통해 운영 원본 `127.0.0.1:8283`을 조회합니다. Stage 8284는 외부에 연결하지 않습니다.
전환 후에는 WSL에서 `~/.local/bin/prism-tailscale-url`로 웹, `~/.local/bin/prism-quick-url`로 MCP 주소만 확인합니다. 각 명령은 최근 150초 이내의 검사 성공과 서비스 실행을 요구합니다.
내부 조회 프록시는 GET 허용 목록을 검사합니다. 이 프록시를 직접 외부에 노출하지 마십시오.
Cloudflare가 HTTPS를 종료하며 URL은 터널을 새로 시작할 때 변경됩니다.
임시 터널이므로 주소의 지속성이나 가용성을 보장하지 않습니다.

- WSL 사용자 서비스 이름은 prism-quick-access입니다. 서버는 127.0.0.1의 18797 포트에만 바인딩합니다.
- 기존 MCP 가상환경과 로컬 인증서, cloudflared 실행 파일, 조회 전용 프록시가 필요합니다.
- 웹 토큰은 ~/.config/prism-quick/web.token에 보관합니다. MCP에는 별도의 기존 access.token을 사용합니다. 각 파일은 소유자 전용이며 서로 다른 32바이트 무작위 값을 URL 안전 형식으로 저장합니다.
- 웹은 HTTPS에서만 로그인하고 8시간 후 세션이 만료됩니다. 상태창의 로그아웃으로 세션을 폐기합니다. 조회 프록시에 GET만 전달합니다.
- MCP 경로는 /mcp입니다. Streamable HTTP와 Bearer 인증을 사용합니다. 허용된 도구는 health, watchlist, snapshot, real_account입니다. 계좌 정보가 포함될 수 있으므로 토큰을 채팅이나 URL에 붙여넣지 마십시오.
- 터널의 비인증 MCP 거부(401)와 웹 API 응답(병행 401, 분리 후 404)을 검증한 뒤 ~/.config/prism-quick/url에 주소가 저장됩니다. 외부 점검은 계좌 조회를 호출하지 않습니다.
- 서비스 확인은 systemctl --user status prism-quick-access로 합니다. 외부 경로만 끄려면 systemctl --user disable --now prism-quick-access를 사용합니다. 로컬 MCP는 별도로 유지됩니다. 터널 상태 파일이 없으면 미확인으로 표시합니다.
- 검증은 MCP 가상환경에서 python -m pytest --confcutdir=tests tests/test_quick_access.py tests/test_tailscale_web.py tests/test_swing_monitor.py 및 Node 22에서 node --test tests/gui-health.test.mjs로 실행합니다.

감시 에이전트에는 [전용 감시 인증](../status_mcp/README.md#감시-전용-연결)만 제공합니다.
게이트웨이와 로컬 서버가 각각 권한을 검사하고, 일반 조회와 감시 요청은 각자 별도 도구 목록을 사용합니다.
감시용 파일 추가·교체 시 두 서비스에 같은 값이 적용되어야 합니다. Quick Tunnel을 다시 시작하면 외부 주소가 바뀔 수 있습니다.

## 전환과 복구

장중 설치·재시작을 금지합니다. 운영 대시보드 폴더와 DB, 토큰 파일, 매매 및 승인 설정은 변경하지 않습니다.
두 관문은 별도 버전으로 실행합니다. 변경 전 실행 링크·서비스 설정·주소 도구의 복구본과 정확한 SHA를 따로 보존합니다.
실제 주소·계정·비밀값은 문서나 로그에 남기지 않습니다.

1. 병합된 검증 버전을 운영 폴더 밖의 전용 읽기 전용 작업트리로 준비합니다. 사용자 서비스
   `prism-tailscale-web.service`는 `~/.local/share/prism-tailscale-web/current`를 사용합니다.
   `prism-access-url`을 `~/.local/bin/prism-tailscale-url`로 설치합니다. 기존 공개 관문은 유지합니다.
2. 본인 계정 기기만 443에 접근할 수 있도록 권한을 확인하고, MagicDNS와 HTTPS 인증서를 확인합니다.
   기존 Serve 매핑이 없을 때만 `sudo tailscale serve --bg --https=443 http://127.0.0.1:18798`을 실행합니다.
   Funnel, 전체 주소 바인딩, DNS·기본 라우팅 변경은 하지 않습니다. 다른 서비스 포트는 공개하지 않습니다.
3. Serve에서 전달한 본인 계정, 고정 호스트와 HTTPS, 단일 Tailscale IP를 확인합니다.
   `tailscale-web.json`은 IP에 연결해 원래 호스트로 TLS 인증서를 검증하고, 가짜 전달 헤더를 Serve가
   덮어쓰는지와 현재 관문의 비인증 응답(웹 API 401, MCP 404)을 확인합니다. 실패 시 인증 조건을 풀지 않습니다.
   실제 휴대폰에서 Wi-Fi를 끄고 로그인, 차트, 조회 제한, 로그아웃 및 Tailscale 해제 후 차단을 확인합니다.
4. **사용자가 LTE 확인을 완료하기 전에는 이 단계로 넘어가지 않습니다.** 다른 배포의 관문 경로 검사와
   겹치지 않는지 확인합니다. wave6 prepare에서 저장한 기존 경로와 precheck 시점의 경로는 같아야 합니다.
   새 MCP 주소 반영 방법을 확인한 뒤 `~/.local/share/prism-quick/current` 링크만 검증본으로 원자 교체하고
   `mcp-only.conf`를 사용자 서비스 `prism-quick-access.service.d/`에 적용합니다.
   주소 도구를 `prism-quick-url`로도 설치하고 daemon-reload 후 공개 관문만 한 번 재시작합니다.
5. `quick.json`의 mode=mcp, 웹 루트·로그인·정적 파일·조회 API 404, 무인증 POST /mcp 401,
   일반·감시별 도구 목록과 권한 차단을 확인합니다. 새 주소 반영 후 휴대폰에서도 재확인합니다.
   앱 상태와 다음 정기 작업 결과를 구분합니다. 계좌 조회나 주문으로 시험하지 않습니다.
6. 복구 시 신규 Serve 설정만 `sudo tailscale serve --https=443 off`로 해제하고 웹 서비스만 중지합니다.
   공개 관문까지 전환했다면 먼저 기존 링크·주소 도구·서비스 설정을 복원하고 daemon-reload 후 해당 관문만
   재시작합니다. 새 URL의 인증과 MCP 연결을 확인한 뒤 신규 웹을 내립니다. 기존 배포 스크립트의 검사를 우회하지 않습니다.
