# MI와 Point B 화면 연결 계약 · 2026-12-16

기준 종목은 OCI홀딩스 010060, 날짜는 한국 거래일입니다. 화면 담당 작업트리를 변경하지 않았습니다. 화면 통합 검증은 별도로 진행합니다. 일일 편집본은 08시 실측 원장을 대체할 수 없습니다.

- `GET /api/market-intelligence?ticker=010060&date=YYYY-MM-DD`의 `macro`, `report`는 기존 표시용이고 `dailyMacro`, `dailyReport`는 일일 편집본입니다. 일일 자료는 `prism_mi_daily_macro`, `prism_mi_daily_reports`에 저장됩니다. `recentAvailability`는 자료 존재 표시입니다. 장전 실측은 원장의 발행 증명과 출처가 연결되어야 합니다. `asOf` 조회에 편집본이나 복원본을 합치지 마십시오. 시간별 요약은 별도 원장의 두 출처 실행 ID와 일치해야 합니다.
- `GET /api/point-b-replay?paperDate=YYYY-MM-DD&datasetId=<sha256>`는 격리된 모의 DB의 단일 거래일을 처음부터 재검증합니다. `point-b-paper-day-v1`의 `status`는 판단, `orders`는 모의 예약, `fills`는 체결, `completed`는 종료된 거래 수입니다. `minute`은 한국 자정 이후 분입니다. WAIT는 신규 주문과 체결이 없습니다. `classification=synthetic`이며 실측 수익 그래프에 사용하지 않습니다. 404는 자료 부재, 422는 검증 불가입니다.
- `GET /api/point-b-replay?resultId=<id>`의 기간 성과는 9월 11일~12월 14일 63일 전체가 `freeze.status=VERIFIED_OBSERVED`인 경우에만 `freeze.net`과 `freeze.equity`를 사용합니다. 날짜별 `cash`, `shares`, `liquidationValue`가 비용 반영 잔액입니다. `freeze.missingDates`와 기존 결과의 누락 필드는 미검증으로 표시합니다. 검증 구간 부분집합, OFF 또는 합성 결과로 대체하지 않습니다. 주문과 체결은 `on.orders`, `on.events`에서 구분합니다.
- 전환 후 승인 SHA와 응답 헤더 `x-prism-serving-sha`를 맞추고, 새 브라우저 세션에서 캐시 없이 같은 날짜의 원장·API·화면을 대조합니다. 비공개 경로도 동일해야 합니다. 일치하기 전 주소나 성과를 공표하지 않습니다.
