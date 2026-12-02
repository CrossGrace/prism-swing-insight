# Agent 진입 관찰

규칙 후보가 생긴 시점 또는 완성 15분봉 시점에 관찰 스냅샷을 만듭니다. 두 조건이 같은 분에 발생하면 한 스냅샷에 이유를 함께 담습니다. 1분·5분·일봉은 관찰 시각에 완료된 자료만 담습니다.

```sh
node tools/export_swing_entry_snapshot.mjs <dataset.json> <policy.json> <cutoff> > snapshot.json
python -m swing_insight.agent_shadow snapshot.json --log /private/path/shadow.sqlite --fresh
```

컷오프는 오프셋을 포함한 봉 완료 시각입니다. 예를 들어 09:14 봉이면 `2026-11-05T09:15:00+09:00`입니다. `--fresh`는 유료 관찰 요청입니다. 의견은 매매로 전달되지 않습니다. 관찰 결과는 아래의 동일 구간 재생에서 비교합니다.

실제 기록된 진입 의견은 `node tools/compare_swing_entry_traces.mjs <dataset> <policy> <trace-array> [추가지연분]`으로 후반 구간에서 비교합니다. 규칙만 실행한 장부와 동일한 지연·비용에서 제때 도착한 거절만 적용한 장부를 만듭니다. 시도·제때 도착·지연·누락·거절 횟수를 함께 출력합니다. 관찰 데이터가 없는 구간은 규칙대로 체결하며 이후에 생성한 응답을 과거 체결에 적용하지 않습니다. 수익은 거래비용 차감 기준이며 모델 호출비는 별도입니다.
