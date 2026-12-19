# PRISM 로컬 운영

관심종목 등록·DB 점검·누락 복구·모의 재생·장전 확인은 [$prism-watchlist](skills/prism-watchlist/SKILL.md)를 사용합니다.
Windows에서 링크가 일반 텍스트로 보이면 위 기준본을 읽습니다. WSL Ubuntu-24.04에서 로컬 DB를 사용합니다.
대시보드는 결과를 조회합니다. 사용자 요청 없이 실계좌 주문, SHADOW, 신규 기업별 유료 수집을 켜지 않습니다.

| 요청 | WSL 명령 |
|---|---|
| DB 상태 확인 | `~/.local/bin/prism-watch status` |
| 확인한 종목 등록과 2일 분봉 진단 | `~/.local/bin/prism-watch add 005850 에스엘` |
| 시세 증분 동기화 | `~/.local/bin/prism-watch sync` |
| 특정 종목 누락 복구 | `~/.local/bin/prism-watch prices sync 005850 --repair` |
| 패턴 검색 | `~/.local/bin/prism-watch prices pattern 005850 --interval 5m` |
| 기업자료 확인 | `~/.local/bin/prism-watch company status` |
| 무결성·백업 확인 | `~/.local/bin/prism-watch backup` |
| 장전 증거 대조 | `~/.local/bin/prism-watch preopen` |

Windows에서는 `wsl.exe -d Ubuntu-24.04 -u lucki -- /home/lucki/.local/bin/prism-watch status`를 사용합니다.
배포·작업 재개 시 운영 인수인계 파일과 API.md, 정규 실행 전 [장전 체크리스트](docs/MONDAY_PREOPEN_2026-12-21_ko.md)를 읽습니다.

## 운영 경계

- 관심종목 DB는 ~/.local/state/prism-watchlist/market/mi.sqlite3입니다. 기존 DB1과 같은 검증 코드를 사용하는 별도 보관본입니다. 종목별 JSON은 조회용 결과입니다. 기존 DB1 18787, 독립 시황 DB 18786, 모의 판단 자료를 혼동하지 않습니다.
- 등록부는 symbols.json입니다. 시장 데이터 추가는 기업자료 비용 승인과 분리합니다. 005850의 상세자료와 장전 수집은 승인됐습니다. 공통 거시자료는 OCI의 기존 수집을 재사용합니다.
- WSL 사용자 타이머는 prism-watch-sync, prism-watch-company, prism-watch-preopen, prism-watch-backup입니다. Windows에서는 PRISM-WSL-LocalRuntime으로 로그인 중 실행을 유지합니다. 로그인·전원·시간대·다음 실행과 마지막 종료 결과를 함께 확인합니다.
- 백업은 전용 backups 아래 최근 7회입니다. manifest.json 해시와 별도 복원본 무결성을 재확인한 후 장애 복구 시에만 잠금 및 원본 보존을 거쳐 교체합니다. 과거 시점에 나중에 받은 자료를 끼워 넣지 않습니다.
- R3는 모의 연구입니다. OCI 기존 실험, 호가·청산시각 보정 재생, 당일 추적을 분리합니다. 에스엘 재생은 67거래일 중 첫날을 준비에 쓴 66건의 독립 판단입니다. 결과 미확정 호출은 자동 중복하지 않습니다.
