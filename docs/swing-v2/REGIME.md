# 시장 국면 관찰

완료·공개 시점이 확인된 KOSPI 일봉은 기존 PRISM Market Pulse로 분류합니다. 장중 추세, 지수 대비 상대 강도, 거래량은 OCI 완료 분봉의 관측값으로 받습니다. 시장 조정은 즉시 위험 회피 상태로 표시합니다. 증거가 부족하면 미확인으로 표시합니다.

국면 전환 확인 횟수와 전환 대기시간은 연구 실행에서 지정합니다. 전략 후보는 실험별로 등록된 전략만 산출합니다. 현재 전략이나 계좌 비중은 변경하지 않습니다.

`python -m swing_insight.agent_shadow snapshot.json --log /private/path/shadow.sqlite --fresh --compare-regime`로 동일 시점의 규칙 관측과 Agent 의견을 기록할 수 있습니다. 스냅샷의 `index_bars`에는 날짜·종가·거래량·완료 여부·이용 가능 시점이 필요합니다. 기존 OCI 분봉에는 KOSPI 일봉과 업종 데이터가 포함되지 않아 국면별 실제 검증은 별도 데이터가 필요합니다.
