# Agent 진입 관찰

규칙 후보가 생긴 시점 또는 완성 15분봉 시점에 관찰 스냅샷을 만듭니다. 두 조건이 같은 분에 발생하면 한 스냅샷에 이유를 함께 담습니다. 1분·5분·일봉은 관찰 시각에 완료된 자료만 담습니다.

```sh
node tools/export_swing_entry_snapshot.mjs <dataset.json> <policy.json> <cutoff> > snapshot.json
python -m swing_insight.agent_shadow snapshot.json --log /private/path/shadow.sqlite --fresh
```

컷오프는 오프셋을 포함한 봉 완료 시각입니다. 예를 들어 09:14 봉이면 `2026-11-05T09:15:00+09:00`입니다. `--fresh`는 유료 관찰 요청입니다. 의견은 매매로 전달되지 않습니다. 승인·거절 판단을 미래 성과 및 지연 체결과 함께 검증하는 단계는 후속 작업입니다.
