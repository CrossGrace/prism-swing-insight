# Swing 운영 배포 전 검증

## 브랜치와 비용

- `main`: 최신 통합 코드. PR 및 main push에서 CI와 Swing predeploy를 실행한다.
- `release`: 승인된 main SHA만 fast-forward한다. 강제 push 및 자동 배포 승격 금지.
- PRISM의 기본 운영은 로컬 WSL 실행과 Cloudflare 외부 접근이다. 이 문서와 워크플로는 빌드·브라우저 검증만 수행하고 사이트 CD 연결이나 배포를 설정하지 않는다. 사이트 CD 연결은 별도 운영 담당이 관리한다.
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

사용자가 운영 배포를 명시적으로 승인한 경우에만:

```bash
python tools/swing_release_gate.py <40-character-main-SHA> --promote
```

이는 GitHub `release` ref를 non-force 방식으로 갱신한다. 연결된 site CD가 이 ref를 감시한다면
외부 배포가 시작될 수 있으며, site CD 연결과 실제 배포는 별도 운영 담당이 관리한다.
직접 GitHub UI에서 release를 수정하면 이 스크립트를 우회할 수 있으므로 branch protection은 별도 설정한다.
