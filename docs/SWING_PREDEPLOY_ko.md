# Swing 운영 배포 전 검증

## 브랜치와 비용

- `main`: 최신 통합 코드. PR 및 main push에서 CI와 Swing predeploy를 실행한다.
- `release`: 승인된 main SHA만 fast-forward한다. 강제 push 및 자동 배포 승격 금지.
- GitHub Actions는 빌드와 검증만 수행한다. [WSL 배포 절차](LOCAL_RELEASE_DEPLOYMENT_ko.md)에 따라 로컬 Stage에서 병합본을 확인하고, 운영 전환 후 [Tailscale 웹과 Cloudflare MCP](../tools/quick_access/README.md)를 각각 검증한다. 병행 중인 기존 공개 웹은 휴대폰 LTE 확인 전까지 유지한다.
- GitHub Actions 사용량과 artifact 저장 용량은 GitHub 요금 정책의 적용을 받는다.

## 배포 없는 빌드 / 검증

GitHub Actions > Swing predeploy > 해당 main 실행 > Artifacts에서
`swing-dashboard-<SHA>`를 받는다(7일 보존). BUILD_COMMIT.txt에서 정확한 SHA를 확인한다.
CI에서는 운영용 정적 산출물을 만드는 `python tools/build_swing_dashboard.py`를 실행한다.
운영 비밀값을 주입하지 않으므로 선택적 OCI 과거 차트와 실운영 API/DB 검증은 포함되지 않는다.

로컬에서 main checkout 후:

```bash
python tools/build_swing_dashboard.py
python tools/verify_swing_preview.py --serve
```

브라우저에서 http://127.0.0.1:8765/#dashboard 접속. 서버는 loopback에만 열리며
외부 서버리스 함수로 요청하지 않는다. API 읽기는 명시적 503, 쓰기/주문은 405.
실제 데이터가 표시되는 환경이 아니다. 저장/갱신은 불가능하며 레이아웃과 탐색 검사용이다.
기존 PointA E2E는 synthetic API 응답과 데이터로 기능을 검증한다.

```bash
python -m pip install playwright
python -m playwright install chromium
python tools/verify_pointa_replay.py
python tools/verify_swing_preview.py
```

## Release gate

GitHub CLI 로그인 및 저장소 접근 권한 필요. main의 full SHA를 명시한다.
기본 동작은 읽기 전용이다.

```bash
python tools/swing_release_gate.py <40-character-main-SHA>
```

CI / Report data safety / Swing predeploy가 정확한 main push SHA에 대해 성공하고
동일 SHA의 artifact가 유효하며 release가 fast-forward 가능한 경우만 통과한다.
artifact가 만료되면 해당 main push의 Swing predeploy 실행을 GitHub Actions에서 다시 실행한다.
수동 workflow_dispatch 실행은 연구용으로 사용할 수 있으나 release gate의 push 검증을 대신하지 않는다.

로컬 Stage에서 해당 SHA를 검증하고 운영 배포 승인을 받은 경우에만 다음 명령을 실행한다.

```bash
python tools/swing_release_gate.py <40-character-main-SHA> --promote
```

이 명령은 GitHub의 `release` 브랜치만 순방향으로 갱신한다.
[운영 전환과 외부 확인](LOCAL_RELEASE_DEPLOYMENT_ko.md)까지 수행한 뒤 반영 결과를 보고한다.
