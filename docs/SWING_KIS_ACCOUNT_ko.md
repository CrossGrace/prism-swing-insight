# Swing 국내주식 실전·모의 공통 Mock 계좌

[한투 공식 국내주식 예제](https://github.com/koreainvestment/open-trading-api/blob/main/examples_user/domestic_stock/domestic_stock_functions.py)와 [잔고 응답 필드](https://github.com/koreainvestment/open-trading-api/blob/main/examples_llm/domestic_stock/inquire_balance/chk_inquire_balance.py)를 기준으로 정리했습니다.
아래 경로는 실전 서버 https://openapi.koreainvestment.com:9443 의 /uapi/domestic-stock/v1/trading/ 아래에 있습니다.

| 용도 | 경로 | 실전 | 한투 모의 | Swing 연결 |
|---|---|---|---|---|
| 잔고·예수금 | inquire-balance | TTTC8434R | VTTC8434R | Mock |
| 매수 가능 조회 | inquire-psbl-order | TTTC8908R | VTTC8908R | Mock |
| 매도 가능 조회 | inquire-psbl-sell | TTTC8408R | 미확인 | Mock |
| 최근 3개월 일별 주문·체결 | inquire-daily-ccld | TTTC0081R | VTTC0081R | Mock |
| 정정·취소 가능 조회 | inquire-psbl-rvsecncl | TTTC0084R | 미확인 | Mock |
| 현금 매수·매도 | order-cash | TTTC0012U · TTTC0011U | VTTC0012U · VTTC0011U | Mock |
| 정정·취소 | order-rvsecncl | TTTC0013U | VTTC0013U | Mock |

## 실행 방법

이 문서는 Mock 계좌만 설명합니다. 실제 계좌의 종합 현황은 [화면 검증](GUI_PRODUCTION_ko.md)의 현황 화면 절을 따릅니다. 화면에는 한투로 요청을 보내는 단추가 없습니다.

종목별 Mock 조회 응답(`?view=live-status&ticker=종목코드`)에는 선택 종목의 최근 Mock 실행 잔고와 전체 체결이 들어 있습니다. 2026-12-25 화면 정리 뒤로 이 값을 그리는 화면은 없습니다. 저장 실행이 없으면 미확인으로 표시합니다. 종목별 독립 실행이므로 다른 실행의 자금을 합산하지 않습니다.

- 기존 읽기 전용 GET /api/gui/v1/snapshot 경로에서 대조가 끝난 Mock 값만 전달합니다. 계좌번호와 주문번호는 화면에 전달하지 않습니다. Cloudflare 설정과 주문 시험용 POST의 접근 제한은 그대로 유지합니다.
- 매매 내역은 체결 시각 역순이며 같은 시각에는 원장 기록 역순입니다. 거래일과 매수·매도 조건으로 필터링하고 일별 잔고에서 수량과 비중의 변화를 볼 수 있습니다. 보유 시작일은 가장 최근에 잔고가 0주에서 양수로 바뀐 날짜입니다.

- 로컬 POST /api/live-runs 및 /api/simulation-runs 는 동일한 모의투자 요청을 처리합니다. 실전 경로는 executionMode가 mock인 POST만 받습니다. 기존 엄격한 장전 계획 검증과 초기 자금 1,000만 원을 그대로 사용합니다. 실행 번호와 저장소를 공유합니다.
- result.execution.account에 현금, 주문 가능 현금, 매도 가능 수량, 체결 목록, 체결 직후와 일별 마감의 보유 이력이 들어갑니다. 비중은 평가액을 총평가액으로 나눈 값입니다. 수수료와 세금은 재생 원장을 따릅니다. 미체결 상태는 접수한 Mock 주문에 한정하며 재생 엔진의 미체결 후보 전체를 뜻하지 않습니다.
- 위 Mock 실행은 실전·모의 형식 모두 한투 서버에 접속하지 않습니다. 기존 계좌 환경변수를 설정해도 실계좌 조회로 바뀌지 않습니다. TR과 주문 필드는 매핑 검사용이며 실제 호가 단위, 증거금, 결제일 또는 거래소 접수 여부를 보장하지 않습니다.

## 계좌 조회와 주문 시험

로컬 화면과 같은 출처에서 POST /api/gui/v1/kis-account 또는 /api/gui/v1/paper-account에 ticker와 선택적 run을 쿼리로 지정하고 x-prism-account 헤더를 read로 설정합니다. 본문이 없으면 최근 100개 잔고 기록과 체결 목록을 반환합니다.

주문 시험은 run을 지정하고 아래와 같은 JSON을 보냅니다. 한 요청에 최대 32개 동작을 실행합니다. 응답의 replies는 요청 순서대로 기록됩니다. 시험은 매번 저장 실행의 마감 잔고에서 시작하며 원장을 변경하지 않습니다.

```json
{"mode":"mock","commands":[
  {"op":"buy","id":"a","price":10000,"qty":2},
  {"op":"amend","id":"b","orderId":"a","price":9900,"qty":1},
  {"op":"openOrders"},
  {"op":"cancel","id":"c","orderId":"a"},
  {"op":"buyingPower"}
]}
```

sell은 buy와 같은 형식입니다. amend의 qty는 정정 후 잔여 수량입니다. balance는 보유 중일 때 평가용 price가 필요합니다. sellable, executions, openOrders는 각각 매도 가능 수량, 체결, 미체결을 반환합니다. 주문 접수는 자금 또는 주식만 예약합니다. 체결은 저장된 1분봉 재생에서만 반영하며 API 사용자가 체결 내역을 직접 입력할 수 없습니다.
