# OCI홀딩스 Agent 관찰 계약

`swing_insight.agent_shadow`는 Responses API에 `gpt-6-luna`와 `reasoning.effort=max`를 지정합니다. 진입·국면·보유·청산 해석을 구조화된 의견으로 남깁니다. 요청에 도구를 전달하지 않으며 의견을 주문, 정책 편집 또는 위험 파라미터에 연결하지 않습니다.

스냅샷은 `ticker`(`010060`), `role`, `snapshot_id`, 오프셋을 포함한 `as_of`, 후보 `strategy_ids`를 받습니다. `minute_bars`, `five_minute_bars`, `daily_bars`, `memories`의 각 근거는 고유 `id`, `complete`, `available_at`을 포함합니다. 스냅샷 당시 사용 가능했던 근거만 각각 최대 30·24·60·5개 전달합니다.

응답의 스냅샷·종목·판단 역할, 근거 ID, 후보 전략을 다시 확인합니다. SQLite에 요청별 키, 사용량과 지연을 남기고, 동일 입력은 저장된 결과를 돌려줍니다. 초기 호출 한도는 KST 하루 60건, 최대 출력 8,192토큰, 응답 대기 25초입니다. 실패 요청도 한도에 포함하고 자동 재시도는 하지 않습니다. 스냅샷 시점과 실제 요청·응답 시각을 따로 기록하므로 사후 생성한 의견을 당시 이용할 수 있었던 의견으로 재현하지 않습니다. `--usd-per-million INPUT CACHED_INPUT OUTPUT`을 지정하면 기록된 토큰으로 비용을 추정합니다. 추론 토큰은 출력 토큰에 이미 포함되어 있으므로 두 번 계산하지 않습니다.

```sh
python -m unittest discover -s tests -p test_swing_agent_shadow.py
python -m swing_insight.agent_shadow snapshot.json --log /private/path/shadow.sqlite --fresh
```

두 번째 명령은 명시적으로 API 호출을 실행합니다. API 토큰은 환경 설정으로 전달합니다. 대시보드, Supabase, 실제 응답 관측은 후속 마일스톤에서 연결합니다.
