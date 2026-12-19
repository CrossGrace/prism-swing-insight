# PRISM GUI 통합 및 운영 확인표 · 2026-12-16

## 변경 범위

- 기준 main은 `d1d5bc0d40a4f789e5ac132615309749e39f37d4`입니다. 비교용 #68의 `8f90bdc3157208b5179d15123b7d6c3301fbde29`에서 staging/index.html 상단, 다섯 탭과 해시, staging/styles.css 상단을 가져왔습니다. 합성 화면 모듈, 샘플 서버, 시세 모의 공급자, 외부 차트 패키지는 포함하지 않았습니다. 기존 승인은 운영에 적용하지 않습니다.
- `server/local-dashboard.mjs`의 로컬 루트 GET /에서 `dashboard/swing/gui/index.html`을 제공합니다. 기존 /index.html 및 기존 API는 유지합니다. 새 화면은 app.mjs, model.mjs, styles.css만 사용합니다. SVG 봉을 누르고 주·일·분봉을 바꾸면 선택 구간을 중심으로 다시 그립니다. + 표시는 같은 칸의 여러 기록입니다. 하단 원장 버튼으로도 상세를 볼 수 있습니다.
- `server/handlers/gui-snapshot.mjs`는 GET /api/gui/v1/snapshot?ticker=010060&view=paper-policy 등을 처리합니다. 종목은 010060·010120, view는 live-status, live-policy, paper-policy, market-intelligence, agentic-decision입니다. 정책 화면에서만 run UUID를 추가할 수 있습니다. 선택 목록은 종목별 최근 30개입니다. 잘못된 요청은 400, 없는 실행은 404, 쓰기는 405, 저장소 미준비는 503입니다.
- `tools/prism_local_store.mjs`에 기존 저장 경로 검증 후 읽기 전용 연결과 query_only 트랜잭션을 여는 함수를 추가했습니다. 기본 자료 생성·마이그레이션·전체 DB 복사 없이 조회합니다. 단일 실행 16 MB, 분봉 5 MB, 봉 10만 개 상한입니다. 기존 MI 검증에서 테이블 전체를 읽는 경우와 SQLite의 실행 목록 정렬 비용은 실제 크기에서 미측정입니다.
- `server/handlers/simulation-runs.mjs`의 원본 대조 함수를 공개해 재사용합니다. MI 게시 검증을 통과한 조회 경로를 사용합니다. 판단 원본·조정안과 저장 ID가 맞아야 개별 기록에서 판단을 연결합니다. 판단이 있었다는 사실만으로 손익 기여를 추정하지 않습니다.
- 모의 가격은 저장된 series를 우선하고, 없으면 동일 종목·datasetId·기간으로 제한합니다. 한국 시각 기준으로 저장된 봉만 집계합니다. 원장에만 있는 항목은 차트에 붙이지 않습니다. orders는 주문, events는 체결, trades의 exitDate·exit는 청산입니다. 청산 표시 가격은 거래 전체 평균 매도가입니다. 원본 분할매수 지정가 주문은 매수 형식으로 표시하고 제출 시각이 없으면 활성 시각임을 밝힙니다. 수입 원장의 방향은 추정하지 않습니다.
- 실전투자현황은 저장 분봉 마지막 가격과 기준 시각만 제공합니다. 외부 시세 요청은 0회입니다. 실계좌와 실제 적용 정책의 확인 경로가 없어 미확인으로 표시합니다. 실전투자 정책은 모의 정책을 읽기 전용으로 미리 봅니다. Agentic ON 검증 순손익·이익 기여도는 제공하지 않습니다.

## 확인한 범위

Node 22.24.0에서 아래 세 명령을 순서대로 실행하여 11건, 2건, 2건이 통과했습니다. 첫 파일은 CI의 Dashboard production build에도 추가했습니다. 구문과 git diff --check도 확인했습니다.

```sh
node --max-old-space-size=128 tests/gui-snapshot.test.mjs
node --max-old-space-size=128 --test-name-pattern='promotes release SHA|allows only loopback' tests/local-release-manager.test.mjs
node --max-old-space-size=128 --test-name-pattern='saved decisions and plans|local replay never reuses' tests/local_simulation_runs.test.mjs
```

- 임시 SQLite에 결정론적 입력과 실제 createRun 출력을 넣어 서버 요청 처리기까지 확인했습니다. 종목·소유자 격리, 시각 누락, 매수·매도·청산, 원본 연결, MI 게시 제한, 빈 자료, 인증·준비 오류, 늦은 응답 무시를 검사했습니다. DOM 대역에서 320·1200px 폭으로 탭과 차트 동작을 확인했습니다.
- 별도로 저장소의 v3-provider-reference.json을 providerRuns와 표준 가져오기로 변환해 임시 저장소에서 조회했습니다. 과거 실행 7개 중 1개에 체결 38건·청산 5건이 있었습니다. 나머지 6개는 원장이 없습니다. 해당 표본에는 주문 원장과 분봉이 없어 가격·주문 표시는 확인하지 못했습니다. 실제 운영 표본은 조회하지 않았습니다.
- Stage는 이 세션 전용 루프백 임시 포트 0을 요청했으나 EPERM으로 할당되지 않았습니다. 공유 Stage 포트는 조회하거나 변경하지 않았습니다. 브라우저 실행 환경에서 아래처럼 비어 있는 임시 포트(예시 18283)와 별도 빈 저장소를 사용하십시오. 포트를 점유한 프로세스는 중지하지 않습니다. 공개 주소·터널은 만들지 않습니다.

```sh
PRISM_LOCAL_HOST=127.0.0.1 PRISM_LOCAL_PORT=18283 PRISM_STORAGE_ROOT="$(mktemp -d)" node server/local-dashboard.mjs
```

확인 주소는 http://127.0.0.1:18283/#/paper-policy 및 http://127.0.0.1:18283/api/gui/v1/snapshot?ticker=010060&view=paper-policy 입니다. 빈 저장소에서는 API 503이 정상입니다. 별도 격리 표본을 준비한 뒤 데스크톱·모바일에서 가로 넘침, 탭 줄바꿈, 터치 선택, 겹친 기록, 시각·종목 전환, 인증 만료 및 GET 전용 통신을 확인합니다. 실제 렌더링과 터치 검사는 미완료입니다.

## PR #82 검토 후 추가 확인

- 기존 /#dashboard, /#results, /#editor, /#results/실행ID, /#research/v3 등은 같은 해시의 /index.html로 이동합니다. 새 탭은 #/로 시작합니다.
- 가져온 실행에서 원장 누락을 빈 배열로 바꾼 경우에는 상세 건수를 미확인으로 둡니다. 원본 모의 실행에서 확인된 빈 체결·청산 목록은 0건입니다. 주문 계획 재생이 분할매수 지정가 방식으로 실행됐음을 확인한 내부 주문만 매수로 분류합니다.
- 종목 보고서의 항목 ID는 기존 SECTIONS 제목을 쓰고 출처 제목·제공처·HTTPS 도메인·날짜를 표시합니다. 원본 URL과 매개변수는 보내지 않습니다.
- 브라우저가 있는 환경에서 `python3 tools/verify_gui_bookmarks.py`로 임시 SQLite와 임의 루프백 포트에서 Chromium 320px 터치·1280px 클릭, 과거 주소·저장 실행·V3 보고서, 겹친 매도 체결 선택과 GET 전용 통신을 확인합니다. 이 세션은 Playwright 미설치 및 포트 권한 제한으로 브라우저 검사가 미실행입니다.

## 승격과 복구

1. 동일 작업트리의 변경 파일과 새 파일을 모두 검토하고 테스트한 뒤 커밋합니다. clean 상태와 원격 main을 다시 확인합니다. 별도 GUI PR의 최종 SHA에 대해 독립 검토와 전체 검사 성공(라이선스 포함)을 확인합니다. 변경 시 재검토합니다. #68·#77은 병합 대상에서 제외합니다.
2. main 병합 후 원격 release부터 승격할 main까지의 전체 변경을 검토합니다. 이번 조회의 release는 `d1e96800898d8b8884c038520f89d74e382c9946`입니다. 기준 main까지 이미 51개 파일 차이가 있고 MI 작업자·배포 관리자 변경이 포함됩니다. 별도 작업 담당자가 선행 변경을 정리하고 GUI 외 변경이 승격되지 않는지 확인할 때까지 보류합니다. 로컬 origin/release는 이번 조회에서 오래된 값이었습니다.
3. 승인된 깨끗한 main에서 release로만 순방향 승격합니다. release 변경은 관리자의 자동 감지를 유발할 수 있으므로 사전에 기존 활성 SHA와 이전 버전 디렉터리, 재시작 가능성, 관리자 소유권, MI 작업과의 충돌 여부를 확인합니다. 공유 서비스·저장소·Cloudflare 설정을 변경하지 않습니다.
4. 상위 조정자가 정확한 후보 SHA와 clean 상태, 격리 사전 검사, 이전 버전 복귀 리허설을 확인한 뒤 기존 관리자 절차로 활성화합니다. 포트는 기존 비공개 Cloudflare Access 및 원본 JWT 검증을 유지한 127.0.0.1:8283입니다. 인증된 경로의 /, /gui/app.mjs, 다섯 조회 API와 브라우저 화면, 미인증 거부, 새 오류 및 활성 SHA를 각각 확인합니다. 정기 실행은 별도 관측합니다.
5. 사전 검사 실패 시 기존 버전을 유지합니다. 새 프로세스 기동 또는 활성 SHA 기록 실패 시 관리자의 이전 버전 재기동과 상태 파일을 확인합니다. 활성화 이후 이상이면 추가 승격을 중단하고 담당자가 보관한 이전 clean 버전을 기존 운영 복구 절차로 재기동해 동일 검사를 반복합니다. 후속 수정은 정상 PR과 순방향 승격으로 진행합니다. 강제 푸시, DB·인증 파일 복원, 다른 서비스 중지는 금지합니다. 격리된 실패 처리 검사만 통과했으며 실제 이전 버전 복구는 미검증입니다.

## WSL의 OCI 장전 현황과 가격 실험

- 로컬 대시보드의 실행 환경에만 `PRISM_OCI_BOARD_ROOT`(DB1 운영 디렉터리)와 `PRISM_OCI_STUDY`(검증한 OCI 실험 디렉터리)를 지정합니다. 기본값은 비활성입니다. 전용 프록시에는 정적 모듈 `/gui/oci-view.mjs`의 GET과 HEAD가 필요합니다. 같은 조회 API에서 paper-policy, 010060, YYYY-MM-DD 형식의 date 조합만 실험 분봉용으로 허용합니다. 쓰기 권한은 추가하지 않습니다.
- 현황은 DB1의 120거래일 일봉과 장전 예약을 표시합니다. 거시·기업 탭의 상단은 기존 공개 기준 시각까지 저장된 최근 참고 요약입니다. 자료 기준일과 저장일을 구분합니다. 하단은 독립 보관 DB입니다. 일봉은 18787의 market/read, 요약은 intelligence/read, 장전 상태는 18789의 status.json을 사용합니다. 인증은 DB1 디렉터리의 READER.env만 읽습니다.
- 모의투자와 AI 판단 탭은 같은 실험의 result.json과 daily-plans.json을 읽습니다. 모의투자 탭에서 분봉을 펼치면 실험 날짜와 종목을 대조한 뒤 minutes.json에서 해당 날짜만 표시합니다. 종목, 기간, 마지막 누적 수익률과 원본 보고서를 운영자가 대조한 뒤 경로를 지정합니다. 기본 비용의 일별 기록과 비용 강화·최근 구간의 독립 집계를 구분합니다. 과거 가격 실험을 장전 원장이나 실전 정책에 기록하지 않습니다.
- 브라우저에서 두 종목과 다섯 탭을 전환합니다. OCI 전용 데이터가 LS ELECTRIC에 남지 않아야 합니다. 조회 기준일 다음 날 저장한 자료는 당시 화면에서 제외합니다. 읽기 실패·휴장·미실행은 별도로 표시합니다. 서비스 설정을 해제하면 기존 화면으로 복귀합니다.
