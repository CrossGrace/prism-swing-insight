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

## 시황 수집과 공급자별 비교

```sh
node tools/collect_swing_v3_market.mjs 010060 --kis --naver --profile FAST --cache /private/provider-cache > /private/market-live.json
node tools/collect_swing_v3_market.mjs 010060 --profile TIME_MACHINE --as-of 2026-10-06T09:00:00+09:00 --cache /private/provider-cache > /private/market-archive.json
node tools/compare_swing_v3_providers.mjs /private/oci-dataset.json /private/market-live.json
node tools/review_swing_v3_promotion.mjs /private/forward-report.json /private/extension-report.json
```

`PERPLEXITY_API_KEY`는 수집 실행 환경에서 지정합니다. Fast와 Standard는 Perplexity Agent API의 `fast`와 `low` 프로필이고, Finance는 공식 금융 검색 도구를 추가합니다. Time Machine은 별도의 Search API에서 `snapshot_as_of`를 전달합니다. 공급자 날짜만 있는 기록은 날짜가 끝난 뒤의 컷오프에서 사용합니다. 수신 실제 시각은 별도로 보존합니다. 참고 문서 [Agent API 이전](https://docs.perplexity.ai/docs/agent-api/migrate-from-sonar/how-to) · [Time Machine](https://docs.perplexity.ai/docs/search/time-machine).

`--base`로 이전 증거를 이어 붙이고 `--import-kis`, `--import-naver`, `--import-gemini`로 별도 공급자 수집물을 조합합니다. KIS 장중 수집은 기존 KIS 인증 환경과 전일 지수·확정 분봉을 사용합니다. KIS와 네이버 수집물은 `receivedAt`과 정규화한 `rows`를 받습니다. Gemini는 `receivedAt`, `ticker`, 출처별 `url`, `title`, 선택적 `date`와 `snippet`을 담은 `sources` 배열을 받습니다.

`--luna-log /private/luna.sqlite --source-arm S04 --role market --trigger SESSION_OPEN --event-id <event>`를 붙이면 수집이 끝난 직후 현재 스냅샷을 구성해 Luna에 전달합니다. 역사 연구는 `--source-arm S06 --archive-luna`와 `--as-of`를 사용합니다. S06은 실제 모델 응답 시각과 가정한 거래 지연을 따로 기록하고, 사전에 고정된 전진 원장에 편입하지 않습니다.

배포 미리보기에서 **V3 연구 → 시황 공급자 비교**를 열어 확인합니다. JSON에 공급자별 원장이 없으면 미수신으로 표시합니다.

## 공급자 인증 점검

수집을 실행할 GitHub 저장소의 Actions Secrets에 `PERPLEXITY_API_KEY`와 `OPENAI_API_KEY`를 설정합니다. KIS는 기존 `KIS_APP_KEY`와 `KIS_APP_SECRET`를 사용합니다. **KIS read-only minute check**에서 업종·LLM 변경이 들어 있는 브랜치를 선택하고 `check_v3_providers`를 켜면 KIS 토큰·분봉과 Perplexity·Luna 연결을 각각 확인합니다. OpenAI의 점검용 응답은 매매 판단 원장에 저장되지 않습니다.

실제 Luna 수집에는 `--luna-log`가 필요합니다. 성과 비교의 API 비용까지 기록하려면 `--luna-rates`에 백만 토큰 기준 입력·캐시 입력·출력 단가(USD) 및 원/달러 환율을 쉼표로 구분해 전달합니다.

## M51~M70 과거 시점 실험

```sh
node tools/run_swing_v3_history.mjs /private/dataset.json /private/context.json \
  --collect-news --cache /private/market-cache --luna-log /private/luna.sqlite \
  --cadence 30 --max-operations 12 --write-evidence /private/next-context.json \
  > /private/history-report.json
```

다음 실행의 두 번째 인자로 바로 전 호출에서 저장한 증거 묶음을 사용하면 캐시와 함께 이어서 수집할 수 있습니다. 공급자·검색 결과가 없는 경우와 Luna 오류는 보고서에 표시합니다. 월·일이나 종가만 있는 파일에는 실행 시각을 부여하지 않습니다. `--releases`는 `series, ticker, observedAt, releasedAt, value, source`를 담은 업종·수급·경제 일정 관측 배열을 받습니다. 해당 날짜의 발표 시각이 있는 파일을 사용합니다. `--store`는 서비스 역할이 접근하는 `prism_v3_market_history` 스키마를 사용합니다.

B01과 B02는 같은 변동성 지정가와 비용에서 시황 규칙 여부를 비교합니다. B03은 가격 근거만 사용합니다. B04는 B02의 시장 규칙을 유지하면서 Luna 판단을 허용합니다. B05는 B04의 입력에 공개 시점이 확인된 뉴스·공시를 추가합니다. 뉴스 항목만 인용한 주문 조정은 차단됩니다. 모든 지정 슬롯의 유효 응답이 갖춰진 실험만 수익률을 제공합니다. 15·30·60분마다 수신·반영·비용을 비교하되 과거 성과로 실거래 판단 주기를 선택하지 않습니다.

Luna는 기본 OpenAI Responses API에 `gpt-6-luna` 및 `max`를 지정합니다. 운영자가 지정한 Responses 호환 주소는 `OPENAI_BASE_URL`로 설정합니다. 시장 시각과 실제 사후 수신 시각을 모두 기록합니다. 여전히 모델이 학습 중 기억한 과거 시장 결과를 배제할 수 없으므로 사후 모델 관측은 `RETROSPECTIVE_ONLY`입니다. API 401·403·404, 응답 제한, 시간 초과와 응답 형식 오류는 따로 확인합니다.

장중 수집 파일을 확보한 뒤 아래 명령으로 동일 세션을 사전 등록 원장에 기록합니다.

```sh
node tools/capture_swing_v3_forward.mjs YYYY-MM-DD /private/kis-dataset.json /private/intraday*.json \
  > /private/session.json
node tools/swing_v3_forward.mjs record /private/v3-forward /private/session.json
```

이미 고정한 원장에는 같은 커밋·Node 버전을 사용합니다. 새 코드를 사용하는 연구는 새 미래 캘린더로 고정합니다.
