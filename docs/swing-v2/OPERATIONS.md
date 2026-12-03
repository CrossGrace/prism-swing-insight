# 모의 운용 승격 검토

`node tools/check_swing_paper_readiness.mjs <evidence.json>`는 독립 검증의 세후·비용 차감 순수익, 손익계수 1.2 이상, 최대 낙폭 10% 이하, 양의 거래 기대손익 및 편도 슬리피지 30bp 결과를 검사합니다. 다섯 번 이상 Agent 실행의 최악 결과를 연구에서 명시한 한도와 비교합니다. 미관측 시장에서 20거래일 이상 축적한 모의 기록과 검토, 미래 정보·중복 주문·위험 규정 위반·주문 오류 0건을 확인합니다.

증거가 빠지면 `UNVERIFIED`, 제출한 결과가 조건을 벗어나면 `FAIL`입니다. 기록이 모두 통과해도 `READY_FOR_REVIEW`로 표시하며 주문 권한이나 운영 설정을 바꾸지 않습니다.

OCI 2026년 9월~12월 재생은 이미 열람한 구간입니다. 자체 재생만으로 독립 검증, 실제 Agent 반복 실행, 전진 모의 운용 성과를 입증할 수 없습니다.

## 비용을 반영한 OCI 분할매수 탐색

V2 연구 화면의 **OCI 분봉으로 비교 실행** 또는 `node tools/tune_swing_oci.mjs <minute-dataset.json>`으로 같은 엔진을 실행합니다. 초기자금 1,000만원, 6차 후 평균단가 기준 5% 손절, 매수 비중 10/10/10/20/20/30%를 고정합니다. 진입 하락폭 1.5/2/3/4%, 추가 간격 0.75/1.5/2.5%, 익절 목표 세 묶음(1.5/3/5%, 2/4/7%, 3/6/9%)의 36조합을 비교합니다.

선정 구간에서 편도 슬리피지 20bp와 30bp 모두 완료 거래 3건 이상, 최대 낙폭 10% 이하, 청산 추정 순수익 양수여야 합니다. 두 시나리오 중 낮은 순수익이 가장 높은 후보를 선정하고, 동률이면 최악 낙폭, 후보 ID 순으로 결정합니다. 적격 후보가 없으면 선정을 보류합니다. 수수료는 편도 10bp, 매도세는 20bp로 고정합니다. 데이터 경계 이후에는 선정 후보와 기존 정책만 새 계좌로 재생하며 50bp와 1분 추가 지연도 비교합니다. 결과는 연구용이며 편집본 복사는 사용자가 직접 선택합니다.

## M16~M25 전진 검증 실행

`tools/swing_forward_paper.mjs`는 개인 디렉터리에 증거를 누적하는 수동 명령입니다. OCI 1분봉과 Luna의 시점이 기록된 관측 파일을 사용합니다. 운영 매매, 예약 호출, 주문 전송과 연결되지 않습니다.

```sh
node tools/swing_forward_paper.mjs lock /private/oci-forward plan-input.json
node tools/swing_forward_paper.mjs record /private/oci-forward session-input.json
node tools/swing_forward_paper.mjs report /private/oci-forward > forward-report.json
node tools/swing_forward_paper.mjs report /private/oci-forward operator-review.json > reviewed-report.json
```

- 등록 입력은 `calendarSource`(거래일 출처), `sessions`(시간순 KST 거래일 20~60개), `warmup`(직전 연속매매 세션의 `[날짜, 분봉 배열]`), `worstAllowedNetPct`(Luna 반복 검증 최악 수익률의 사전 기준, 미결정이면 생략)를 받습니다. 분봉 한 줄은 기존 Policy Lab의 `[HHMMSS, 시가, 고가, 저가, 종가, 거래량]`입니다. 첫 계획일의 KST 자정 전에 고정하며 Node와 엔진 파일, 정책·비용·기간을 기록합니다.
- 당일 입력은 `day`, `source`(분봉 취득 출처), `bars`, `macro`(선택, M13에서 내보낸 당일 관측 배열), `apiCostKrw`(선택, 비용을 확인한 경우), `noMacroEventSource`(선택, 매크로 이벤트가 없었음을 검토한 근거)를 받습니다. `macro`가 비어 있고 별도 근거도 없으면 매크로 상태는 누락입니다. 비용을 생략하면 비용 차감 수익률을 비웁니다. 호출이 없고 비용도 없음을 확인한 날은 0원을 기록할 수 있습니다. 확정 마감 이후 같은 KST 날짜 안에 등록 순서대로 수집해야 합니다. 분봉이 비면 `gapSource`에 거래정지 등 누락을 설명하는 원본 근거를 남깁니다. 미설명 누락은 리포트에서 보류로 남습니다.
- `plan.json`과 거래일 JSON은 같은 경로에 새 이름으로만 게시합니다. 기존 파일 덮어쓰기는 실패합니다. 파일별 해시가 이전 거래일과 등록 계획을 참조합니다. 최초 계획 ID와 마지막 수집 ID는 검토자에게 별도로 보관합니다. 이 해시는 내부 변경·순서를 검출하며 원본 분봉 업체나 시각을 독립 인증하지는 않습니다. 거래일을 놓쳤거나 엔진이 바뀌면 해당 연구를 보류합니다. 수집되지 않은 세션을 사후에 당시 자료로 다시 등록하지 않습니다.
- 리뷰 입력은 `planId`, `terminalId`, `reviewer`, `forwardReviewed`, `futureDataIncidents`, `validation`, `repeats`입니다. 별도의 시간상 독립 검증 `validation`에는 기존 승격 검토의 지표와 `period`, SHA-256 `evidenceId`를 넣습니다. 각 반복은 다른 실제 실행의 `evidenceId`와 `netPct`를 갖습니다. 운영자가 인용 자료와 비용을 확인합니다. 실제 증거가 확인되기 전에는 비워 둡니다.
- **V2 연구 → OCI 전진 검증**에서 리포트를 열면 수집 일수, 결측, 비용·지연별 삼자 비교, 장 마감 평가액 차이, 미충족 항목을 확인할 수 있습니다. 순수익률에 거래 비용을 포함하며 Luna API 비용은 별도 열로 표시합니다. `READY_FOR_REVIEW`는 운영자 검토 가능 상태입니다.

### KIS 마감 분봉 연결

GitHub의 **Ingest KIS minute bars into Supabase**에서 조회할 OCI 날짜와 그 직전 거래일을 지정합니다. `validation_start`와 `end`에는 조회 대상일을 넣습니다. 당일 조회는 정규장 마감 뒤 `completed_today`를 선택합니다. 수집기와 업로더가 각각 마감 여부를 확인합니다. 과거 데이터 업로드 경로는 기존과 같습니다.

```sh
node tools/swing_forward_market_input.mjs oci-minute-dataset.json YYYY-MM-DD > session-input.json
```

이 명령은 대상일 분봉·해시를 당일 입력 형식으로 만듭니다. 브로커 주문 권한은 사용하지 않습니다. Luna 관측 파일과 비용, 분봉 누락 근거는 실제로 확인한 값을 입력합니다.
