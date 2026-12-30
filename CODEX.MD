# PRISM Swing 코드 반영과 로컬 운영

## 세션 시작 시 확인할 배포 순서

**WSL 로컬 Stage 검증 → 승인된 버전으로 WSL 운영 전환 → Tailscale 웹과 로컬 MCP 개별 확인** 순서입니다.
코드와 DB는 Ubuntu-24.04에 있습니다. Cloudflare 공개 웹과 외부 MCP는 모두 종료했습니다. 배포·복구 과정에서도 다시 열지 않습니다.

| 구분 | 확인 대상 | 완료 근거 |
|---|---|---|
| 로컬 Stage | `prism-local-stage` · `127.0.0.1:8284` | 병합한 main 전체 SHA와 실제 응답·프로세스 일치, 변경 기능 통과 |
| 운영 원본 | `prism-approved-release-dashboard` · `127.0.0.1:8283` | 승인된 release 전체 SHA와 실행 경로·응답 일치, 운영 기능 정상 |
| 내부 조회 프록시 | `prism-private-release-proxy` · `10.255.255.253:8283` | 허용된 정적 파일·조회 API 정상, 쓰기 차단 |
| 외부 운영 웹 | Tailscale Serve → `prism-tailscale-web` · `127.0.0.1:18798` → 운영 원본 | 비인증 API 거부와 로그인 후 변경 화면 확인 |
| 내부 MCP | `prism-status-mcp` · `https://127.0.0.1:18796/mcp` | 일반·감시 인증 구분, Tailscale 웹에서 /mcp 차단 |

1. 최신 `origin/main`에서 별도 WSL 작업트리를 만듭니다. Windows에서 열려 있는 브랜치, 과거 인수인계의 SHA, 폴더 이름만으로 실행 버전을 판단하지 않습니다. 운영·Stage 폴더에서 편집하지 않습니다.
2. 변경 범위 테스트와 PR 최종 커밋의 전체 검사 성공 후 병합합니다. 병합된 main의 검사와 산출물을 확인하고, 그 커밋으로 **로컬 Stage**를 검증합니다. 미리보기나 임시 포트 검사만으로 통과 처리하지 않습니다.
3. Stage까지만 요청받았으면 여기서 멈춥니다. 운영 반영 범위가 승인된 경우에만 동일 커밋으로 `release`를 순방향 갱신하고 대상 서비스의 실행 버전을 전환합니다. 병합·브랜치 갱신만으로 실행 프로세스가 교체되지 않습니다.
4. 운영 원본 → 내부 조회 프록시 → Tailscale 웹과 로컬 MCP 순으로 확인합니다. UI 변경은 모바일·PC에서 확인합니다. 정기 작업의 버전과 첫 실행 결과는 별도로 보고합니다.

OCI홀딩스 실전 R5는 사용자 승인으로 2026-12-24부터 운용 중입니다. 운영 전환은 [상시 승인 상태의 배포 검사](docs/SWING_OFFLINE_RELEASE_GUARD_ko.md)를 함께 따릅니다. 실전을 급히 멈추거나 다시 켜야 하면 [비상 안내](docs/EMERGENCY_ko.md)를 봅니다.

[실행 버전 확인 명령과 전환·복구 절차](docs/LOCAL_RELEASE_DEPLOYMENT_ko.md) · [CI 및 release 검사](docs/SWING_PREDEPLOY_ko.md) · [외부 인증](tools/quick_access/README.md)

WSL 인수인계 사본은 `~/prism-mi/CODEX.MD`, Windows 사본은 `C:\Users\lucki\Documents\PRISM\CODEX.MD`입니다. 사본에서 상대 링크를 열 수 없으면 최신 저장소 루트를 기준으로 읽습니다.

한투 현금 1주 시험에서 필수 API 실패나 주문 결과 불명이 발생하면 [실거래 장애 복구 절차](docs/SWING_KIS_RECOVERY_ko.md)를 먼저 적용합니다.

## 관심종목 작업

종목 추가와 과거 모의는 [prism-symbol-add](skills/prism-symbol-add/SKILL.md)를 따릅니다.
기본은 연구 전용입니다. 일일 모의 등록은 명시적으로 요청한 허용 종목에 한합니다. 실투 추가는 지원하지 않습니다.
관심종목 DB 점검·누락 복구·분봉 진단·장전 확인은 [$prism-watchlist](skills/prism-watchlist/SKILL.md)를 사용합니다.
Windows에서 링크가 일반 텍스트로 보이면 위 기준본을 읽습니다. WSL Ubuntu-24.04에서 로컬 DB를 사용합니다.
대시보드는 결과를 조회합니다. 사용자 요청 없이 실계좌 주문, SHADOW, 신규 기업별 유료 수집을 켜지 않습니다.

| 요청 | WSL 명령 |
|---|---|
| DB 상태 확인 | `~/.local/bin/prism-watch status` |
| 연구 종목 추가 전 예상량 확인 | `python -B -m research.swing.onboard add 000660 SK하이닉스 --role research --from 2026-08-11 --to 2026-12-22 --plan` |
| 로컬 시세로 모의 다시 계산 | `~/.local/bin/prism-watch replay 005850` |
| 등록 후 두 경로의 표시 검증 | `~/.local/bin/prism-watch verify 005850` |
| 시세 증분 동기화 | `~/.local/bin/prism-watch sync` |
| 특정 종목 누락 복구 | `~/.local/bin/prism-watch prices sync 005850 --repair` |
| 패턴 검색 | `~/.local/bin/prism-watch prices pattern 005850 --interval 5m` |
| 기업자료 확인 | `~/.local/bin/prism-watch company status` |
| 무결성·백업 확인 | `~/.local/bin/prism-watch backup` |
| 장전 증거 대조 | `~/.local/bin/prism-watch preopen` |

Windows에서는 `wsl.exe -d Ubuntu-24.04 -u lucki -- /home/lucki/.local/bin/prism-watch status`를 사용합니다.
작업 재개 시 WSL의 `~/prism-mi/HANDOFF.md`와 `~/prism-mi/API.md`를 확인합니다. [2026년 12월 21일 장전 기록](docs/MONDAY_PREOPEN_2026-12-21_ko.md)은 해당 날짜에만 적용합니다.

## 명시적 일일 모의 관심종목 등록 완료 기준

1. 등록 전 코드·한글명과 기존 등록 여부를 확인합니다. 종목 추가 스킬이 위임한 `prism-watch add` 한 번으로 시세·패턴 준비, 일봉 모의, 등록부 반영, 분봉 진단, 두 경로 조회 검사까지 진행합니다. 종목마다 화면이나 프록시 허용 목록을 수정하지 않습니다.
2. `verify 종목코드`가 운영 원본과 내부 조회 프록시 양쪽에서 `VISIBLE`을 반환해야 합니다. 이 명령은 Tailscale 웹 로그인을 검사하지 않습니다. `DASHBOARD_PENDING`이면 실패한 경로와 탭을 [표시 복구 절차](docs/GUI_PRODUCTION_ko.md)에 따라 점검합니다. 기존 등록을 유지하고 조회 검사만 다시 실행합니다. 유료 수집을 반복하지 않습니다.
3. Tailscale 웹에 로그인한 뒤 대시보드에서 다시 조회 후 종목명·코드, 일봉·분봉, 패턴 네 종류와 모의투자 진단을 확인합니다. 승인된 기업자료와 완료한 과거 재생이 있다면 해당 탭의 날짜·건수도 확인합니다. `VISIBLE`은 표시 검사입니다. 분봉 공백·시세 신선도·예약 실행 결과·실전 전환 여부는 별도로 보고합니다.
4. 추가 종목은 `render=OK`와 `daily`의 기간·비용 차감 수익률·최대 낙폭·청산 건수·승률·평균 이익 및 손실·손익비·보유 수량을 확인합니다. 그래프와 일지 링크를 함께 보고합니다. 체결 0건은 성과 근거가 없습니다. 가격 수집만 성공하면 완료로 보고하지 않습니다.
5. 모의 결과는 최근 완료 일봉 최대 121개로 기존 RSI 반등 진단을 재생합니다. 30개는 준비에 사용합니다. 최소 32개 미만 또는 중간 공백은 `PAPER_PENDING`입니다. 누락은 원인을 확인하고 복구한 뒤 재검증합니다. 등록 정보는 유지합니다. 새 일봉 수집 시 자동 재계산합니다.
6. 빠른 모의는 상승장 가정, 기업 필터 제외, 1천만 원·정수 주식·복리 기준입니다. 수수료와 체결가 차이는 편도 각각 0.10%, 매도세는 0.20%입니다. 실전투자 정책 및 별도 승인한 과거 장전 판단과 구분합니다. OCI 전용 화면은 유지합니다.

## 운영 경계

- 관심종목 DB는 DB1의 ~/.local/state/prism-agent-db1/stores/watch/mi.sqlite3입니다. 2026-12-24 저녁에 저장소를 [DB1](docs/DB1_ko.md) 하나로 합쳤습니다. 옛 위치 ~/.local/state/prism-watchlist/market의 파일은 합치기 전 자료이며 더는 갱신되지 않습니다. 종목별 JSON은 조회용 결과입니다. OCI 시세와 AI 참고자료를 조회하는 18787, 독립 시황 DB 18786, 모의 판단 자료를 혼동하지 않습니다.
- 등록부는 DB1의 registry.json입니다. 역할이 watch인 종목만 화면에 나옵니다. 지금 어떤 종목인지는 `prism-watch status`로 확인합니다. 뺀 종목은 역할이 left이고 뺀 날짜가 함께 있습니다. 목록에서는 빠지지만 기록은 계속 열립니다. 시장 데이터 추가는 기업자료 비용 승인과 분리합니다. 005850의 상세자료와 장전 수집은 승인됐습니다. 공통 거시자료는 OCI의 기존 수집을 재사용합니다.
- 관심종목의 WSL 사용자 타이머는 prism-watch-sync, prism-watch-company, prism-watch-preopen, prism-watch-backup입니다. DB1의 지표·뉴스·AI 결정은 prism-db1-gather, 하루 요약은 prism-symbol-days, 공시는 prism-company-filings, 정책 모의 비교는 prism-policy-lab, D드라이브 사본은 prism-offsite-backup이 맡습니다. 설치된 예약과 시각은 `systemctl --user list-timers 'prism-*'`로 확인합니다. Windows에서는 PRISM-WSL-LocalRuntime으로 로그인 중 실행을 유지합니다. 로그인·전원·시간대·다음 실행과 마지막 종료 결과를 함께 확인합니다.
- 백업은 전용 backups 아래 검증된 최근 7회를 유지합니다. 초과분은 해시와 파일 목록을 확인해 backups/retired로 이동하며 자동 삭제하지 않습니다. 손상·추가 파일·이름 충돌이 있는 세트는 제자리에 둡니다. 디스크 여유를 확인합니다.
- 백업 한 세트는 SQLite 5개(prices, reference, legacy, 수급 flows, 과거 분봉 minutes), records.tar.gz, 비공개 원장 ledger.tar.gz입니다. company, summary, gathered, policy와 다시 모을 수 없는 과거 뉴스 news는 파일이 있으면 함께 넣습니다. 연구 종목 분봉과 차트 저장소는 이 백업에 없고 [D드라이브 사본](docs/DB1_ko.md)에만 있습니다. 원장은 날짜별 events.jsonl·order-refs.jsonl·status.json·preflight.json과 practice-broker.json을 포함합니다. 승인·잠금·실행 준비 파일은 제외합니다. 주문 참조가 있어 원문을 공유하지 않습니다. 구형 세트의 해시 통과는 신규 항목의 백업 증거가 아닙니다.
- 복원 시험은 비공개 새 디렉터리에서만 수행합니다. 세트에 든 모든 SQLite의 무결성·외래 키와 원장의 파일별 바이트 일치, JSONL 순서를 확인합니다. manifest.json 해시와 별도 복원본 무결성을 재확인한 후 장애 복구 시에만 잠금 및 원본 보존을 거쳐 교체합니다. 과거 시점에 나중에 받은 자료를 끼워 넣지 않습니다.

## 조회와 수집 검증

- 먼저 `~/.local/bin/prism-watch audit`를 실행합니다. storage는 무결성·중복·백업 해시·공개된 요약과 DB의 일치 여부입니다. closeVerified와 과거 분봉 공백은 따로 확인합니다. status의 lastAttempt가 OK인지, 해당 거래일 예약 이후 수신했는지 확인합니다.
- 신규 등록은 KIS의 종목 코드와 한글 종목명 일치를 확인한 뒤 최소 일봉 121거래일, 완료한 분봉 2거래일과 오늘 완료된 구간을 요청합니다. 이력이 짧으면 실제 자료만 저장합니다. 진단은 완전한 두 거래일이 필요합니다. 과거 장전 판단이나 유료 기업 수집은 시작하지 않습니다.
- 보관 위치는 종목별 history/한국날짜/수신시각.json입니다. 실측 일봉과 분봉은 SQLite에 시점별로 남습니다. 동일 봉은 중복 적재하지 않습니다. 5분봉과 주봉은 완전한 하위 봉으로 계산합니다. 1분·5분 검색은 최대 62거래일을 읽습니다.
- 시세는 평일 07시 30분, 09시부터 16시까지 매시 04분, 15시와 16시 40분, 20시 10분에 갱신합니다. 15시 40분부터 당일 일봉을 요청합니다. 장중 분봉은 예약 시점까지 닫힌 구간입니다. 08시 18분 기업 수집은 에스엘만 승인됐습니다. 매일 16시 30분 백업, 평일 08시 55분 점검입니다.
- 거래일 달력은 30일 미만이 남으면 KIS CTCA0903R의 연속 날짜와 기존 4일을 대조해 연장합니다. 저장한 뒤에 바뀐 개장일은 하루 한 번의 대조가 고칩니다([안전 규칙](docs/SWING_SAFETY_ko.md)). DB1 마감 작업과 분봉 보관소가 그 수정을 이어받습니다. 거래소의 [연초 지연 개장 공지](https://kind.krx.co.kr/investwarn/investattentEtcMarket.do?method=searchInvestAttentEtcMarketMain)를 반영했습니다. 2027년 10월 말 전에 다음 수능일 등 특수 거래시간을 검증해 tools/watch_calendar.py를 갱신합니다. 증빙이 없는 날짜를 임의로 영업일로 만들지 않습니다.
- 전용 조회는 WSL 127.0.0.1 포트 18790의 GET /api/market/read와 /api/pattern/search입니다. 기존 DB1 READER.env의 Bearer 인증으로 symbol, as_of, origin=receipt, interval을 보냅니다. 5m 검색에는 threshold=0.70을 지정합니다. 일봉의 closeCheck와 decisionEligible=false를 확인합니다. 조회 권한으로 수집을 실행할 수 없습니다.
