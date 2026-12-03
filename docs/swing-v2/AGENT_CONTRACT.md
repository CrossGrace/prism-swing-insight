# OCI홀딩스 Agent 관찰 계약

`swing_insight.agent_shadow`는 Responses API에 `gpt-6-luna`와 `reasoning.effort=max`를 지정합니다. 진입·국면·보유·청산 해석을 구조화된 의견으로 남깁니다. 요청에 도구를 전달하지 않으며 의견을 주문, 정책 편집 또는 위험 파라미터에 연결하지 않습니다.

스냅샷은 `ticker`(`010060`), `role`, `snapshot_id`, 오프셋을 포함한 `as_of`, 후보 `strategy_ids`를 받습니다. `minute_bars`, `five_minute_bars`, `daily_bars`, `memories`의 각 근거는 고유 `id`, `complete`, `available_at`을 포함합니다. 스냅샷 당시 사용 가능했던 근거만 각각 최대 30·24·60·5개 전달합니다.

응답의 스냅샷·종목·판단 역할, 근거 ID, 후보 전략을 다시 확인합니다. SQLite에 요청별 키, 사용량과 지연을 남기고, 동일 입력은 저장된 결과를 돌려줍니다. 초기 호출 한도는 KST 하루 60건, 최대 출력 8,192토큰, 응답 대기 25초입니다. 실패 요청도 한도에 포함하고 자동 재시도는 하지 않습니다. 스냅샷 시점과 실제 요청·응답 시각을 따로 기록하므로 사후 생성한 의견을 당시 이용할 수 있었던 의견으로 재현하지 않습니다. `--usd-per-million INPUT CACHED_INPUT OUTPUT`을 지정하면 기록된 토큰으로 비용을 추정합니다. 추론 토큰은 출력 토큰에 이미 포함되어 있으므로 두 번 계산하지 않습니다.

```sh
python -m unittest discover -s tests -p test_swing_agent_shadow.py
python -m swing_insight.agent_shadow snapshot.json --log /private/path/shadow.sqlite --fresh
```

두 번째 명령은 명시적으로 API 호출을 실행합니다. API 토큰은 환경 설정으로 전달합니다. 대시보드, Supabase, 실제 응답 관측은 후속 마일스톤에서 연결합니다.

## 일일 지정가 매크로 의견

기존 명령에 `role: "MACRO"` 스냅샷을 전달합니다. 스냅샷에는 목표 KST 거래일인 `target_session`과 최대 12개의 `macro_evidence`를 넣습니다. 근거에는 `id`, `kind`, `source`, `summary`, `complete`, `available_at`을 기록합니다. `kind`는 금리 결정(`RATE_DECISION`), 업종 자금 이동(`SECTOR_FLOW`), 시장 충격(`MARKET_SHOCK`) 중 하나입니다. 적용 조건에 맞는 시점별 근거는 입력자가 수집합니다.

`APPROVE`와 `UNKNOWN`은 기본 주문을 사용합니다. `WAIT`는 각 미체결 매수 차수의 예정 금액을 최대 3% 줄이고, `VETO`는 미체결 매수를 잠시 정지합니다. 감액과 중지에는 해당 매크로 근거와 `next_review_at`이 필요합니다. 실제 응답 완료 시각보다 앞선 봉, 만료된 응답, 목표 거래일 외의 봉에는 적용되지 않습니다. 보호성 청산과 이미 체결된 주식은 기존 규칙으로 처리합니다. API 호출 실패 시 적용할 의견이 없으므로 기본 주문을 재생합니다.

명령이 출력한 `OBSERVED` 객체를 JSON 배열에 담아 고정된 분봉 파일과 함께 재생합니다. 대시보드는 파일을 연구 입력으로 받고 사후 생성 의견의 시각을 과거로 덮어쓰지 않습니다. 브로커와 정기 실행은 연결하지 않습니다.

SQLite 기록에 여러 세션이 쌓이면 다음 명령으로 재생 파일을 내보냅니다. 대상 거래일은 양 끝을 포함하고 실패·대기 기록은 적용 대상에서 제외합니다. API 응답이나 원장 시각을 다시 만들지 않습니다. 한 파일은 최대 128건, 64 KB입니다.

```sh
python -m swing_insight.agent_shadow --log shadow.sqlite --export-macro 2026-12-03 2026-12-10 > macro-decisions.json
```
