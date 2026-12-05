# V3 검증 실행

## 재생과 대시보드

```sh
node tools/check_swing_v2_baseline.mjs /private/oci-baseline.json
node tools/normalize_swing_v3_indexes.mjs /private/kospi.json /private/kosdaq.json > /private/market.json
node tools/normalize_swing_v3_macro.mjs /private/market.json /private/SP500.csv /private/NASDAQCOM.csv /private/DGS10.csv /private/DEXKOUS.csv > /private/context.json
node tools/run_swing_v3_study.mjs /private/oci-baseline.json /private/context.json > /private/report.json
python tools/build_swing_dashboard.py
```

대시보드의 V3 연구에서 분봉 묶음 및 선택적으로 증거 묶음을 불러옵니다. 브라우저에서 재생하고 JSON으로 내보냅니다. 입력 파일은 브라우저 메모리에서 처리합니다. 참고 화면에는 검증 결과의 요약과 분봉·증거 SHA-256을 포함합니다.

증거 묶음은 `market`, `decisions`, `experience` 배열을 받습니다. 시장 행에 `id`, `series`, `value`, `observedAt`, `availableAt`, `source`를 기록합니다. 종목별 업종·수급·공시는 선택적으로 `ticker`로 제한합니다. 장중 지수는 확정 시점까지의 전일 종가 대비 등락률이며 당일 일봉의 종가와 구별합니다. 금리 변화는 bp, 수급은 원, 뉴스와 공시는 제목이나 짧은 관측 내용입니다. 수집기는 실제 이용 가능 시각을 남겨야 합니다.

## Luna 이벤트 관측

```sh
node tools/make_swing_v3_snapshot.mjs /private/context.json 010060 <current-iso-time> market SESSION_OPEN <event-id> rules > /private/snapshot.json
python -m swing_insight.agent_v3 /private/snapshot.json --log /private/luna-v3.sqlite
```

호출하려면 OpenAI Responses API에 설정된 인증과 Luna 모델 접근이 필요합니다. `--rates`는 입력·캐시·출력 토큰 100만 개당 USD와 KRW/USD 환율을 받습니다. API 응답과 타임아웃은 실제 시각을 기록합니다. 같은 날짜의 동일 이벤트·역할·메모리 구분은 SQLite에서 한 번만 호출합니다. 최초 실행은 시간 제한 안의 실제 스냅샷으로 진행합니다. 과거 시점 파일은 사후 실제 응답으로 등록할 수 없습니다.

정규장 준비와 시장 변화에는 `market`, 매수 검토에는 `buy`, 보유 후 청산 검토에는 `sell`을 사용합니다. 메모리 대조는 해당 스냅샷에서 이미 완료된 경험이 있을 때 `memory`로 호출합니다. 원장 출력의 개별 객체를 증거 묶음의 `decisions`에 넣습니다. 오류·만료·미수신 시 기존 규칙을 재생합니다.

## 전진 원장

```sh
node tools/swing_v3_forward.mjs lock /private/v3-forward /private/freeze-input.json
node tools/swing_v3_forward.mjs record /private/v3-forward /private/session-input.json
node tools/swing_v3_forward.mjs report /private/v3-forward > /private/forward-report.json
```

잠금 시 `ticker`, `calendar`, `calendarSource`, `warmup`을 입력합니다. `warmup`은 직전 14개 확정 세션의 분봉 배열입니다. 세션 입력에는 `date`, `source`, `bars`와 당시 `market`, `decisions`, `experience`를 포함합니다. 초기 20세션과 추가 60세션은 진행 상태를 따로 표시합니다. 시작 전 확정한 엔진·캘린더를 사용하며 당일 증거만 기록합니다. `OPERATOR_REVIEW`는 당초 기준을 검토할 단계입니다.

2026-12-07 시작의 기존 V2 계획은 엔진이 이미 고정되었습니다. V2 원본 계획을 재생할 때는 검증된 커밋 `979ea6ff8cf31d80ee274ee1c64a1651f69db101`의 별도 worktree와 Node v24.22.3을 사용합니다. V3 원장은 별도로 보관합니다.
