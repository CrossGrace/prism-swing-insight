# Swing 국내주식 실계좌 조회

[한투 공식 국내주식 예제](https://github.com/koreainvestment/open-trading-api/blob/main/examples_user/domestic_stock/domestic_stock_functions.py)와 [잔고 응답 필드](https://github.com/koreainvestment/open-trading-api/blob/main/examples_llm/domestic_stock/inquire_balance/chk_inquire_balance.py)를 기준으로 정리했습니다.
아래 경로는 실전 서버 https://openapi.koreainvestment.com:9443 의 /uapi/domestic-stock/v1/trading/ 아래에 있습니다.

| 용도 | 경로 | 실전 | 한투 모의 | Swing 연결 |
|---|---|---|---|---|
| 잔고·예수금 | inquire-balance | TTTC8434R | VTTC8434R | GET |
| 매수 가능 조회 | inquire-psbl-order | TTTC8908R | VTTC8908R | GET |
| 매도 가능 조회 | inquire-psbl-sell | TTTC8408R | 미확인 | 미사용 |
| 최근 3개월 일별 주문·체결 | inquire-daily-ccld | TTTC0081R | VTTC0081R | 미사용 |
| 정정·취소 가능 조회 | inquire-psbl-rvsecncl | TTTC0084R | 미확인 | 미사용 |
| 현금 매수·매도 | order-cash | TTTC0012U · TTTC0011U | VTTC0012U · VTTC0011U | 미사용 |
| 정정·취소 | order-rvsecncl | TTTC0013U | VTTC0013U | 미사용 |

## 로컬 연결

1. 대시보드 서버 프로세스에만 PRISM_KIS_READONLY=1, KIS_APP_KEY, KIS_APP_SECRET, KIS_ACCESS_TOKEN, KIS_CANO(8자리), KIS_ACNT_PRDT_CD(2자리)를 설정합니다. 실전 계좌와 같은 앱의 유효한 토큰이 필요합니다. 이 서버는 토큰을 발급하거나 갱신하지 않습니다. 브라우저와 저장소에 인증 정보를 입력하지 마십시오.
2. 기존 모의 실행 저장소를 지정한 Node 22.13 이상에서 node server/local-dashboard.mjs 를 실행합니다. 외부 터널과 분리된 로컬 전용 프로세스를 사용하십시오. 기본 주소는 http://127.0.0.1:8283/ 입니다.
3. 실전투자현황 또는 실전투자 정책에서 종목을 선택하고 ‘잔고 조회 및 기록’을 누릅니다. 이력은 해당 서버 사용자 홈의 .prism-kis/balance.sqlite 파일에 계좌·상품별로 보관합니다. 파일에는 금융 정보가 평문으로 저장됩니다. 계좌번호와 토큰은 저장하지 않습니다. 화면은 최근 100건을 표시하며 파일의 자동 삭제는 없습니다.

## 해석

- 보유 비중은 종목 평가액을 계좌 총평가액으로 나눈 값입니다. 분모가 0 이하이면 미확인입니다. 예수금과 선택 종목의 시장가 기준 주문 가능 현금을 구분합니다. 주문 직전 지정가별 한도나 출금 가능 금액으로 사용할 수 없습니다.
- 시각은 잔고 조회가 끝난 한국 시각입니다. 조회 사이의 체결 시각이나 최초 매수일을 추정하지 않습니다. 잔고 조회 실패 시 과거 기록만 표시하며 모의 비교를 중단합니다.
- 실전 정책 탭과 모의 정책 탭은 동일한 저장 실행을 선택할 때 같은 정책, 마지막 거래일의 모의 주문과 검증된 판단 기록을 읽습니다. Swing의 모의 체결은 자체 재생 결과입니다. 한투 모의 서버를 호출하지 않습니다.
- 실계좌의 현재 수량·비중과 선택한 모의 실행의 마지막 장 마감 수량·비중을 비교합니다. 기준일, 계좌 규모, 다른 보유 종목의 영향이 있으므로 차이를 주문량으로 사용하지 않습니다. 사후 복원 판단도 실전 주문으로 전송하지 않습니다.
- 실주문을 연동하려면 실제 체결·미체결·부분 체결 및 취소를 주문번호로 대조하고, 기존 보유분과 전략 보유분을 구분해야 합니다. 현재는 주문을 생성하거나 정정하지 않습니다.
