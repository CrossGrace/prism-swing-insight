# DB1 통합 저장소

DB1은 상태 폴더의 `prism-agent-db1` 하나입니다. 수집기마다 SQLite 파일 하나를 쓰고, 종목 목록과 읽는 방법은 하나입니다.

| 이름 | 내용 | DB1 안의 위치 | 옛 위치 |
|---|---|---|---|
| `ai` | OCI 시세, AI 판단 참고자료 | `archive` | 그대로 |
| `reference` | 공통 시황 | `local-feed/reference` | 그대로 |
| `watch` | 관심종목 일봉·분봉·패턴 | `stores/watch` | `prism-watchlist/market` |
| `minutes` | 과거 분봉 보관소 | `stores/minutes` | `prism-minute-archive/market` |
| `research` | 연구 종목 분봉 | `stores/research` | `prism-minute-archive-research/market` |
| `chart` | 과거 시황·차트 시계열 | `stores/chart` | 차트 보관소(`PRISM_CHART_ARCHIVE`) |
| `feed` | 수급과 실시간 시세 기록 | `stores/feed` | `prism-feed/flows.sqlite3` |

## 전환 설정
`prism-agent-db1/unified.json`이 있으면 모든 읽기와 쓰기가 DB1로 갑니다. 없으면 옛 위치를 씁니다. Python은 `mi_service/locate.py`, 화면은 `tools/db1_locate.mjs`가 같은 규칙을 적용합니다. 설정을 읽지 못하면 추측하지 않고 멈춥니다. 자료가 두 곳으로 갈라지는 일을 막기 위해서입니다.

종목 목록은 `prism-agent-db1/registry.json`입니다. 역할 `watch`만 화면에 나옵니다. `research` 종목은 봉인 기간과 함께 저장하고 화면에는 나오지 않습니다.

## 명령
`--apply`가 없으면 아무것도 바꾸지 않습니다.
```bash
python -B -m tools.db1 status
python -B -m tools.db1 copy --apply       # 복사. 여러 번 실행해도 되고 중단되면 이어서 합니다
python -B -m tools.db1 on --apply         # 전환
python -B -m tools.db1 off --apply        # 새 자료를 옛 위치로 되돌리고 전환 취소
python -B -m tools.db1 conflicts          # 저장소끼리 값이 다른 봉(날짜·항목·해시만 표시)
```
- `copy`와 `on`은 옛 저장소를 바꾸거나 지우지 않습니다. 표마다 행 수와 해시를 비교합니다.
- `on`은 수집기가 실행 중이거나, 복사 뒤 옛 자료가 늘었거나, DB1을 모르는 버전의 서비스가 있으면 멈춥니다. 옮긴 저장소를 쓰지 않는 서비스는 확인한 뒤 `--unaffected`로 이름을 적습니다.
- `off`는 옛 저장소가 전환 뒤에 따로 바뀌었으면 멈춥니다. 덮어쓰기 전 파일은 `stores/returned`에 남깁니다.
- 전환 뒤에는 계속 떠 있는 서비스를 다시 시작합니다.

## 함께 읽기
`tools.db1.connect()`는 모든 파일을 읽기 전용으로 한 번에 엽니다. `bars()`는 봉마다 값 하나를 `watch`, `ai`, `minutes`, `research` 순서로 고릅니다. 다른 값도 출처, 받은 시각, 수정 이력과 함께 남습니다. 앞 저장소가 제외한 봉을 뒤 저장소 값으로 되살리지 않습니다. 봉인 기간은 나오지 않습니다.

## R5와 실전 실행기
R5의 최근 5일 분봉, 전일 기준가, 거래일 달력은 관심종목 저장소에서 읽으므로 전환하면 DB1을 따라갑니다. 미국 지표(`prism-display-fred`), R5 판단 기록(`prism-r5`), 보유 주식의 저장된 전일 종가(`prism-agent-db1/paper/prices`)는 옮기지 않습니다. 실행기는 시작할 때 거래일 달력이 필요합니다. `unified.json`이 깨져 있으면 저장소를 읽지 못할 때처럼 시작하지 못합니다. 이미 시작한 날의 매도는 이 파일을 다시 읽지 않습니다.

## 실시간 시세
주문은 전과 같이 `prism-feed/latest.json`을 읽습니다. `prism-db1-feed`가 옆에서 1초마다 시세를, 10초마다 수급을 DB1에 적습니다. 이 기록이 멈춰도 주문과 시세 수신에는 영향이 없습니다. 화면의 수급만 늦어집니다. 1초 사이의 중간 체결은 저장하지 않습니다.
