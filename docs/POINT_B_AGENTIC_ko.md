# Point B + Agentic Decision 연구 재생

`node --test tests/point_b_agentic.test.mjs`로 합성 입력을 검증한다. Node 22 이상에서 별도 키나 DB 없이 실행한다.
테스트와 재생은 오프라인으로 실행한다. 원래 Point A와 저장된 Point B를 변경하지 않는다.

`tools/point_b_agentic.mjs`의 `compare(days, packets, {stress: false})`에 010060의
`prepareReplay`가 만든 시간순 세션과 날짜별 장전 자료를 전달한다.
검증 구간의 첫날에도 전체 시계열에서 준비된 전일 기준가를 사용하고 자본은 새로 시작한다.
가격 자료와 판단 입력은 분리한다. 당일 분봉은 체결과 보유 평가에만 쓰인다.

- packets[거래일]에는 source, asOf, macro, company, a1, l4가 필요하다. 예시는 테스트의 fixture를 참조한다.
  시각에는 시간대가 필요하다. 당일 preopen 거시 지표와 종목 브리핑만 허용한다. 요약문은 제외한다.
  두 응답은 각각 sent, completed, text(원본 JSON 문자열)를 가진다. observed는 각 요청 본문 UTF-8의
  SHA-256 소문자 hex인 requestSha256도 필요하다. 원본 수집기의 시각과 출처는 별도로 검증해야 한다.
  해시만으로 실측 여부를 인증할 수 없다. synthetic은 통합 테스트 전용이다.
- A1-v2와 L4-v3 생성 함수에 메모리 저장소를 주입하며 재생 시 통신을 기록으로 대체한다. 각 응답은 45초 이내,
  두 단계 모두 한국 시각 08시 50분 전에 끝나야 한다. AVOID가 우선하며 이 변형에서는 WAIT도 당일 신규·추가 매수를 막는다.
  누락·오류 시 매수를 막고 audit에 원인을 남긴다. 기존 포지션의 기본 위험 관리는 유지한다.
  하루라도 미검증 또는 합성이면 ON 수익률과 차이를 null로 둔다.
- ALLOW는 첫 하락폭 8%, 간격 0.5%, 목표 7·10·13%에 각각 0.75~1.25 배수를 적용한다.
  35·25·10·10·10·10%에서 단계별 최대 8%p, 절대 변화 합 16%p까지 허용한다. 7차는 금지한다.
  첫 체결 시 기준가와 비중을 고정한다. ON은 직전 완전 세션의 마지막 관측가를 넘는 추가 매수를 막는다.
- 초기 1천만원, 호가 500원, 09시부터 거래량이 있는 분당 1단계, 지정가 10bp 관통 후 시가와 지정가 중 낮은 쪽에 매수한다.
  수수료 10bp와 슬리피지 20bp를 양쪽에 적용하고 매도세 20bp를 더한다. 강화 조건은 관통 30bp, 슬리피지 40bp다.
  매수봉 익절을 금지하고 6차 후 평균가 대비 5% 손절을 우선한다. 첫 매도에 잔여 주문을 취소한다.
  3거래일째부터 15시 19분 관측봉에서 당분 매수가 없고 거래량이 있으면 청산한다. 종료 시 청산비용을 반영한다.

기존 비교 기준은 전체 +24.91%, 독립 추가 8일 +1.51%, 강화 전체 +18.75%다.
누적 +20%는 연구 목표다. 장전 원본이 없는 날은 UNVERIFIED이며 이 재생으로 실제 모델의 성과를 추론할 수 없다.

## 장전 기록과 ON 실행

이 도구는 로컬 연구용 명령이다. 웹 화면, 자동 스케줄, 운영 DB, 주문 시스템을 연결하지 않는다.
먼저 아래 명령으로 기존 기록만 읽을 수 있다. 키와 네트워크는 필요 없다.

```sh
node tools/point_b_agentic_cli.mjs replay oci_minutes.json private-records
```

전체 기간이 기본이다. `--stress`는 강화 비용, `--validation`은 분봉 원본이 이미 지정한 validationStart 이후만 독립 자본으로 평가한다.
자료가 있는 날짜만 임의로 이어 붙이지 않는다. coverage.status는 전부 실측이면 ON, 일부 실측이면 PARTIAL,
합성만 있으면 SYNTHETIC, 유효 기록이 없으면 UNVERIFIED다. daily에서 날짜별 판단·전일 기준가 유무·주문 수·매수 체결 수를 확인한다.
WAIT·AVOID나 기준가 부재로 주문이 없는 날도 유효한 판단은 ON에 포함된다.

### 실측 자료를 새로 만들 때만 실행

거래일 장전의 PRISM 원본 두 건을 `{"source":"observed","macro":거시행,"company":종목행}` 형식의 JSON 객체로 준비한다.
거시행에는 report_date, phase, captured_at, available_at, indicators가 필요하다.
종목행에는 ticker, report_date, phase, collected_at, sections가 필요하다.
두 행 모두 당일 preopen이어야 한다. indicators에서 current만 취하고 executive_summary는 전송하지 않는다.
누락·지연·복원 자료를 실측으로 표시하지 않는다. 저장 폴더는 저장소 밖의 개인 폴더를 사용한다.

```sh
node tools/point_b_agentic_cli.mjs capture preopen.json private-records --live-preopen
```

이 명령만 OPENAI_API_KEY 환경 변수를 사용해 공식 OpenAI Responses API로 장전 근거와 정책을 전송하며 비용이 발생할 수 있다.
한국 시각 08시 50분 전에 끝나도록 충분히 일찍 실행한다. A1과 L4는 각각 최대 한 번 호출한다.
성공 시 point-b-YYYY-MM-DD.json에 근거, 요청 해시, 응답 본문과 해시, 시각을 기록한다. 키와 HTTP 헤더는 기록하지 않는다.
같은 폴더에서 같은 날짜의 중복 실행과 파일 덮어쓰기를 막는다. 실패 시 자동 재시도하지 않는다.
장후 분봉을 확보하면 위 replay 명령으로 검증한다. 요청을 구성하는 코드가 달라지면 해시 검증에 실패할 수 있으므로 기록한 코드 버전을 보관한다.
