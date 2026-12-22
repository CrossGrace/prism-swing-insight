# 2026년 12월 21일 월요일 개장 직전 필수 점검

> **과거 기록** · 2026-12-21 하루에만 쓴 점검표입니다. 같은 날 14시 09분에 Point B 장중 판단과 R3 비교의 정기 실행을 중지했습니다. 현재 정기 모의 정책과 시각은 [종목별 모의 운용](SELECTED_PAPER_ko.md)을 따릅니다.

모든 시각은 한국 기준입니다. OCI홀딩스(010060)의 자동 모의 판단은 Point B입니다. R3는 독립 비교입니다. 에스엘(005850)은 과거 재생과 자료 수집 전용입니다. 실주문과 SHADOW는 끕니다. 실계좌는 조회 전용입니다.

| 시각 | 확인 및 합격 기준 |
|---|---|
| 07:20~08:00 | Windows 로그인·전원과 PRISM-WSL-LocalRuntime 실행, WSL 서비스·예약, 07:30 가격 동기화의 실제 종료 결과를 확인합니다. |
| 08:00 | 12월 18일 일봉·연속매매 마지막 분봉, 121일 평균, 1분·5분·일·주 패턴 상태, 거래일 달력, DB 무결성과 마지막 백업을 확인합니다. |
| 08:10 | 공통 거시 3항목과 OCI 기업 4항목의 당일 수집 상태를 확인합니다. |
| 08:18 | 에스엘 기업 4항목과 수신 시각을 따로 확인합니다. 에스엘 자료 실패를 OCI 판단으로 전파하지 않습니다. |
| 08:30 | 12월 21~23일에는 한국토지신탁·대창·신원의 시세와 각 1주 매수 가능 여부를 따로 점검합니다. 조회 결과는 대시보드의 동전주 항목에서 확인합니다. OCI홀딩스는 시세와 모의 판단만 확인합니다. |
| 08:35 | VERIFIED 상태와 JSON·Markdown 원문 ID, 날짜, 시각을 대조합니다. |
| 08:40~08:50 직전 | OCI 당일 PAPER_READY 또는 검증된 ALREADY_SAVED, plan.json의 종목 경로·날짜·완료 시각·자료 ID·보유량·현금을 대조합니다. |
| 08:52 | 독립 R3가 당일 PREOPEN인지 확인합니다. 어제 PENDING이나 과거 누적 수익률을 오늘의 판단으로 보지 않습니다. |
| **08:55~08:59** | 아래 명령으로 최종 대조합니다. 원장 잔고·미체결 매수·매도 목표와 정책명을 확인하고 시세·정책·수신 기준이 다르면 HOLD를 기록합니다. |
| 개장 이후 | 실제 당일 수신을 별도 확인합니다. 09:04 첫 시세 보관, 10:01 최초 정시 판단, 이후 시간별 변경과 잔고를 대조합니다. 15:19 마지막 연속매매와 15:30 동시호가를 구분합니다. |

~~~bash
systemctl --user list-timers 'prism-*' --no-pager
systemctl --user is-active prism-agent-db1 prism-approved-release-dashboard prism-agent-paper-status prism-pointb-quotes
~/.local/bin/prism-watch status
~/.local/bin/prism-watch audit
systemctl --user is-active prism-watch-reader
systemctl --user show prism-watch@sync.service -p Result -p ExecMainExitTimestamp
~/.local/bin/prism-watch prices status 010060 005850
~/.local/bin/prism-watch company status
~/.local/bin/prism-watch preopen
~~~

## 중단·복구 기준

- 12월 18일 수집 당시 OCI의 KIS 일봉 184,800원과 마감 체결 184,100원, 에스엘의 50,800원과 50,100원이 달랐습니다. 월요일 원본의 수정 여부와 closeVerified를 다시 확인합니다. 불일치가 남으면 정규장 종가 의존 판단을 보류합니다.
- 08:55 검사는 ~/.local/state/prism-watchlist/checks/2026-12-21.json에 기록합니다. HOLD는 운영자 경고입니다. 기존 Point B 자동화를 직접 차단하지 않습니다. 필수 증거가 부족하면 신규 모의 진입과 정책 전환을 보류하고 기존 보호 주문과 원장을 보존합니다.
- 누락은 가격 경로에서만 복구합니다. 요청만 남은 유료 수집과 판단은 먼저 원문·종료 상태를 대조합니다. 08:50 이후 완료한 판단을 소급하지 않습니다. 휴장·무체결·거래정지·미수신을 구분하고 임의 가격으로 채우지 않습니다.
- 관측 사항은 등록, 시작, 종료, API 확인, 원장 반영으로 나누어 남깁니다. 첫 정기 실행 전에는 미관측으로 기록합니다.

12월 24일부터 정기 실계좌 점검은 잔고 조회만 수행합니다. 시세 점검은 유지합니다. 수동 조회 명령 `prism-health-account --probe`는 동전주 세 종목에 한해 매수 가능 여부도 확인합니다. 어떤 경우에도 주문은 전송하지 않습니다.
