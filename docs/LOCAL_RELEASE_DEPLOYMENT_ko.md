# Swing 대시보드 코드 반영 절차

[CODEX.MD](../CODEX.MD)의 순서에 따라 WSL Ubuntu-24.04에서 작업합니다.
검증하는 코드와 실행 중인 코드가 다를 수 있으므로 각 단계의 전체 커밋 ID(SHA)를 기록합니다.

## 1. 현재 버전과 작업 범위 확인

WSL 저장소에서 아래 명령으로 변경 전과 전환 후를 비교합니다. 조회만 수행합니다.

```bash
git ls-remote origin refs/heads/main refs/heads/release
systemctl --user show prism-local-stage prism-approved-release-dashboard \
  prism-private-release-proxy prism-status-mcp prism-tailscale-web \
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
- 다른 세션의 PR·Stage 사용 여부와 이전 운영 설정을 확인합니다. 수집·상태 점검·모의 원장·MCP·Tailscale 웹 관문은 버전이 따로 고정될 수 있습니다. 변경을 소비하는 서비스만 대상으로 정합니다.

## 2. 병합본을 로컬 Stage에서 검증

1. [변경 범위별 검증](SERVER_GIT_OPERATIONS_ko.md)과 PR 최종 SHA의 모든 검사가 성공한 뒤 병합합니다. 최신 main의 push 검사와 동일 SHA 산출물을 [승격 전 검사](SWING_PREDEPLOY_ko.md)로 확인합니다. 정적 미리보기는 레이아웃 검사에만 사용합니다.
2. 대상 SHA로 깨끗한 별도 작업트리를 준비합니다. Stage 폴더에는 `main`, `home`, `release`, `oci-stage-data`만 만들고 **운영 자료를 복사하지 않습니다.** 서비스 파일은 `deploy/stage/prism-local-stage.service`의 `STAGE`를 버전 폴더 이름으로, `CHART_ARCHIVE`를 차트 보관소 경로(`prism-swing-archive` 서비스와 같은 값)로 바꿔 만듭니다. 대시보드 8284와 Stage 시황 조회 8294를 유지합니다.
   - `deploy/stage/run-shared-stage.sh`가 운영 자료를 읽기 전용으로 엽니다. 운영 자료에 쓸 수 있는 상태면 종료 코드 78로 시작을 거부합니다. 한투 조회와 정책·모델 변경은 Stage에서 할 수 없습니다. 화면에서 저장한 실행만 Stage 폴더에 남습니다.
   - 쓰는 프로그램이 닫히면 SQLite의 `-wal`·`-shm` 파일이 사라져 읽기 전용 접속이 실패합니다. 같은 폴더의 `stage-sqlite.mjs`와 `stage_sqlite.py`가 이때만 본 파일을 그대로 읽습니다.
   - 쓰기 시험이 필요한 변경은 Stage가 아니라 별도 사본에서 확인합니다.
3. Stage만 전환한 뒤 1절의 8284 응답, 해당 API와 화면을 대조합니다. 오류·누락·다른 버전이면 운영을 그대로 둡니다. 격리된 검증에 실주문, 실제 수집, 채널 발송을 사용하지 않습니다.

## 3. 승인된 커밋을 운영 원본에 반영

실전 R5가 상시 승인으로 운용 중이므로(2026-12-24부터) [상시 승인 상태의 배포 검사](SWING_OFFLINE_RELEASE_GUARD_ko.md)를 함께 통과해야 합니다. 승인에 묶인 규칙 파일을 바꾸는 배포는 별도 승인·재승인 절차가 필요합니다.

1. 기존 release와 대상 사이의 **모든 변경**, 정기 작업·잠금, 영향받는 DB의 검증된 백업, 이전 작업트리와 복구 설정을 확인합니다. main이나 release가 바뀌면 차이를 재검토하고 새 후보는 Stage부터 다시 검증합니다.
2. 승인 범위 안에서 [release 순방향 갱신](SWING_PREDEPLOY_ko.md)을 수행합니다. 원격과 로컬의 `origin/release`를 대조하고 해당 SHA의 새 운영 작업트리를 준비합니다. 운영 폴더에 파일을 덮어쓰거나 detached HEAD에서 임의로 pull하지 않습니다.
3. `prism-approved-release-dashboard.service`의 유효한 설정에서 `WorkingDirectory`, `ExecCondition`의 HEAD·origin/release·정리 상태 검사, `ExecStart`의 버전 경로를 함께 맞춥니다. 기존 운영 저장소·인증·런타임·환경과 포트를 유지합니다. 여러 설정 파일이 있으면 최종 적용 순서를 확인합니다.
4. 변경한 서비스 설정을 다시 읽고 대상만 재시작합니다. 1절의 8283 응답과 변경 기능·오류를 확인합니다. 운영에서 실행되는 Python·Node 경로와 버전을 확인합니다. 일반 대시보드 변경으로 다른 서비스·예약이나 Cloudflare 설정을 바꾸지 않습니다.

## 4. 사용자가 보는 외부 경로 검증

- [내부 조회 프록시](GUI_PRODUCTION_ko.md)에서 정적 모듈과 변경 API가 허용되는지 확인합니다. `prism-watch verify`의 local과 private는 모두 WSL 내부입니다.
- [개인 접속 절차](../tools/quick_access/README.md)를 따릅니다. Cloudflare 공개 웹과 외부 MCP는 모두 종료했습니다. 배포·복구 시 재활성화하지 않습니다.
- WSL에서 `~/.local/bin/prism-tailscale-url`로 주소를 확인합니다. Tailscale 웹은 비인증 GET /api/gui/v1/health 401 및 POST /mcp 404를 확인합니다. 일반·감시 MCP 도구 목록은 루프백에서만 검증합니다.
- 웹 로그인 후 변경 화면과 API를 검증합니다. 프록시는 실행 SHA 헤더를 전달하지 않으며 게이트웨이는 루트 HTML에 로그아웃을 추가합니다. 동일한 정적 모듈(예를 들어 `/gui/app.mjs`)의 본문 해시와 실제 변경 내용을 운영 원본과 대조합니다. 주소·토큰·쿠키·계좌 원문은 로그나 보고서에 남기지 않습니다.
- 운영 원본, 프록시, 외부 로그인 후 화면, 관련 정기 작업 첫 실행 결과를 구분해 보고합니다. 확인하지 못한 단계는 미확인으로 남깁니다.

## 실패 시 복구

승격을 중단하고 실패한 단계부터 확인합니다. 운영 전환 후에는 보관한 정상 작업트리와 해당 서비스 설정으로 복구합니다. 기존 시작 조건이 새 `origin/release`와 충돌하면 무작정 재시작하거나 검사를 끄지 않습니다. 기존 프로세스를 보존하고 검증한 복구 커밋을 정상 절차로 순방향 반영합니다. 복구 후 같은 경로를 다시 검사합니다. 강제 푸시, 운영 DB 덮어쓰기, 다른 세션의 작업 삭제는 하지 않습니다.

## 종합점검과 거시경제 차트

- 운영과 Stage의 `/api/gui/v1/health`에서 `system.version=1`을 확인합니다. 운영의 `system`과 읽기 전용 MCP `health(section="system")`의 data, 시스템 검사 스킬의 `prod.system`, 화면 상단을 같은 회차에서 대조합니다. `counts`는 원인별 건수이며 `groups[].rows`는 해당 회차의 상세 검사입니다. 참고 기록은 합산하지 않습니다. 실시간 수신 시각은 요청마다 다를 수 있습니다. 실주문 가능 여부는 이 집계로 판단하지 않습니다.
- 대시보드는 `PRISM_SWING_ALERT_ROOT`의 당일 시험 발송 기록과 `PRISM_DISPLAY_FRED_ROOT/history.json`의 지표 수집 결과를 읽습니다. Stage는 같은 경로를 읽기 전용으로 사용합니다. MCP 프로세스의 실행 경로와 실제 도구 호출을 별도로 검증합니다.
- 차트 수집은 대시보드와 분리한 단발 작업입니다. 고정된 버전 경로에서 운영 Python으로 `-B -m tools.display_fred_history`를 실행합니다. 전용 절대 경로 `PRISM_DISPLAY_FRED_ROOT`만 지정합니다. 공개 FRED CSV 9종을 매일 한국 시각 07시부터 23시까지 매시 18분에 확인합니다. 실패한 지표의 이전 값은 유지합니다. 종료 코드 1은 일부 수집 실패, 2는 설정 또는 파일 오류입니다. 최근 시도가 10시간 넘게 없으면 지연입니다.
- 미국 지수는 일별 종가입니다. 뉴욕 기준 직전 평일 16시 이후 수집에 성공했는데 관측일이 이전이면 원천 갱신 대기로 표시합니다. 미국 휴장일은 이 추정에 반영되지 않습니다. 장전 자료와 판단 당시 기록은 수정하지 않습니다. 최신 거시경제 화면에서 5분마다 저장 자료를 재조회합니다. 원천 관측일, 수집 시각, API와 실제 차트를 대조하고 첫 정기 실행은 별도로 확인합니다.

### 미국 지수와 장전 입력 확인

- 운영 Python에서 `python -m pip check`와 `python -B -m tools.market_intelligence_calendar --start YYYY-MM-DD --end YYYY-MM-DD`를 모두 실행해 다음 거래일과 미국 직전 거래일을 확인합니다. 달력 모듈 설치 여부도 확인합니다.
- `tools/prism-swing-indices.service`에 배포 경로와 SHA 확인 조건을 지정합니다. 수집기, 장전 요약, 장전 판단, 대시보드에서 같은 `PRISM_DISPLAY_FRED_ROOT`를 사용합니다. Stage도 같은 자료를 읽기만 합니다.
- 한국 시각 07시 54분과 08시 28분에 현물 종가를 받습니다. 같은 작업을 16시 32분, 18시 36분, 22시 36분에도 실행합니다. S&P 500과 나스닥 종합은 한국투자증권, VIX는 Cboe를 먼저 사용합니다. 대체 출처와 실제 기준일, 수집 시각을 함께 점검합니다. 기존 FRED 자료와 과거 판단은 보존합니다.
- 08시 34분에 두 수집 기록과 08시 10분 요약의 indexCloses를 확인합니다. 08시 40분 이후 OCI 판단 입력과 화면의 종가를 다시 확인합니다. 각 실행 시각 이후의 자료로 과거 결과를 채우지 않습니다. 가격 전용 판단은 기존 범위를 유지합니다.
