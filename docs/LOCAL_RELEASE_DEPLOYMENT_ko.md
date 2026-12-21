# Swing 대시보드 코드 반영 절차

[CODEX.MD](../CODEX.MD)의 순서에 따라 WSL Ubuntu-24.04에서 작업합니다.
검증하는 코드와 실행 중인 코드가 다를 수 있으므로 각 단계의 전체 커밋 ID(SHA)를 기록합니다.

## 1. 현재 버전과 작업 범위 확인

WSL 저장소에서 아래 명령으로 변경 전과 전환 후를 비교합니다. 조회만 수행합니다.

```bash
git ls-remote origin refs/heads/main refs/heads/release
systemctl --user show prism-local-stage prism-approved-release-dashboard \
  prism-private-release-proxy prism-quick-access \
  -p Id -p ActiveState -p MainPID -p WorkingDirectory -p DropInPaths

for port in 8284 8283; do
  printf '\nPort %s\n' "$port"
  headers=$(curl -fsS --max-time 5 -D - -o /dev/null "http://127.0.0.1:$port/") || break
  printf '%s\n' "$headers" | grep -Ei '^(HTTP/|x-prism-serving-sha:|x-prism-process-id:)'
  pid=$(printf '%s\n' "$headers" | awk 'tolower($1)=="x-prism-process-id:" {print $2}' | tr -d '\r')
  [[ "$pid" =~ ^[1-9][0-9]*$ ]] || break
  dir=$(readlink -e "/proc/$pid/cwd") || break
  printf '%s\n' "$dir"
  git -C "$dir" rev-parse HEAD
  git -C "$dir" status --porcelain --untracked-files=all --ignored=matching
done
```

- 응답 누락, SHA 불일치, 작업트리 변경이 있으면 원인을 확인할 때까지 승격을 보류합니다. Stage의 MainPID는 실행 스크립트일 수 있습니다. 응답 PID와 서비스 소속, 실제 작업 경로를 대조합니다.
- 현재 구조는 Stage가 `~/prism-mi/stages/<버전>/main`, 운영이 `~/prism-mi/release-<버전>`인 별도 작업트리입니다. 과거 `~/prism-mi/release`나 개발용 `~/prism_swing`의 HEAD로 운영 버전을 추정하지 않습니다.
- 다른 세션의 PR·Stage 사용 여부와 이전 운영 설정을 확인합니다. 수집·상태 점검·모의 원장·MCP·터널은 버전이 따로 고정될 수 있습니다. 변경을 소비하는 서비스만 대상으로 정합니다.

## 2. 병합본을 로컬 Stage에서 검증

1. [변경 범위별 검증](SERVER_GIT_OPERATIONS_ko.md)과 PR 최종 SHA의 모든 검사가 성공한 뒤 병합합니다. 최신 main의 push 검사와 동일 SHA 산출물을 [승격 전 검사](SWING_PREDEPLOY_ko.md)로 확인합니다. 정적 미리보기는 레이아웃 검사에만 사용합니다.
2. 대상 SHA로 깨끗한 별도 작업트리를 준비합니다. 기존 `prism-local-stage`의 실제 실행 스크립트를 기준으로 새 경로·커밋·Git 트리 해시를 함께 고정합니다. 대시보드 8284와 Stage 시황 조회 8294, 전용 저장소·제어 경로를 유지합니다. 공유되는 관심종목·상태 자료는 읽기만 합니다.
3. Stage만 전환한 뒤 1절의 8284 응답, 해당 API와 화면을 대조합니다. 오류·누락·다른 버전이면 운영을 그대로 둡니다. 격리된 검증에 실주문, 실제 수집, 채널 발송을 사용하지 않습니다.

## 3. 승인된 커밋을 운영 원본에 반영

1. 기존 release와 대상 사이의 **모든 변경**, 정기 작업·잠금, 영향받는 DB의 검증된 백업, 이전 작업트리와 복구 설정을 확인합니다. main이나 release가 바뀌면 차이를 재검토하고 새 후보는 Stage부터 다시 검증합니다.
2. 승인 범위 안에서 [release 순방향 갱신](SWING_PREDEPLOY_ko.md)을 수행합니다. 원격과 로컬의 `origin/release`를 대조하고 해당 SHA의 새 운영 작업트리를 준비합니다. 운영 폴더에 파일을 덮어쓰거나 detached HEAD에서 임의로 pull하지 않습니다.
3. `prism-approved-release-dashboard.service`의 유효한 설정에서 `WorkingDirectory`, `ExecCondition`의 HEAD·origin/release·정리 상태 검사, `ExecStart`의 버전 경로를 함께 맞춥니다. 기존 운영 저장소·인증·런타임·환경과 포트를 유지합니다. 여러 설정 파일이 있으면 최종 적용 순서를 확인합니다.
4. 변경한 서비스 설정을 다시 읽고 대상만 재시작합니다. 1절의 8283 응답과 변경 기능·오류를 확인합니다. 운영에서 실행되는 Python·Node 경로와 버전을 확인합니다. 일반 대시보드 변경으로 다른 서비스·예약이나 Cloudflare 설정을 바꾸지 않습니다.

## 4. 사용자가 보는 외부 경로 검증

- [내부 조회 프록시](GUI_PRODUCTION_ko.md)에서 정적 모듈과 변경 API가 허용되는지 확인합니다. `prism-watch verify`의 local과 private는 모두 WSL 내부입니다.
- `~/.local/bin/prism-quick-url`로 현재 주소를 로컬에서 확인합니다. [Quick Tunnel](../tools/quick_access/README.md)의 웹과 MCP는 인증이 분리됩니다. 비인증 `GET /api/gui/v1/health`와 `POST /mcp`는 401입니다. 비인증 웹 루트 200은 로그인 화면일 수 있습니다.
- 웹 로그인 후 변경 화면과 API를 검증합니다. 프록시는 실행 SHA 헤더를 전달하지 않으며 게이트웨이는 루트 HTML에 로그아웃을 추가합니다. 동일한 정적 모듈(예를 들어 `/gui/app.mjs`)의 본문 해시와 실제 변경 내용을 운영 원본과 대조합니다. 주소·토큰·쿠키·계좌 원문은 로그나 보고서에 남기지 않습니다.
- 운영 원본, 프록시, 외부 로그인 후 화면, 관련 정기 작업 첫 실행 결과를 구분해 보고합니다. 확인하지 못한 단계는 미확인으로 남깁니다.

## 실패 시 복구

승격을 중단하고 실패한 단계부터 확인합니다. 운영 전환 후에는 보관한 정상 작업트리와 해당 서비스 설정으로 복구합니다. 기존 시작 조건이 새 `origin/release`와 충돌하면 무작정 재시작하거나 검사를 끄지 않습니다. 기존 프로세스를 보존하고 검증한 복구 커밋을 정상 절차로 순방향 반영합니다. 복구 후 같은 경로를 다시 검사합니다. 강제 푸시, 운영 DB 덮어쓰기, 다른 세션의 작업 삭제는 하지 않습니다.
