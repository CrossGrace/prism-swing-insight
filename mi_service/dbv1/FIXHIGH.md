# DB-FIXHIGH v1.3 독립 검증 인계

## 진단과 자체 회귀

두 서비스의 기동 표준 출력에서 실제 주소, 작업 트리 SHA와 열린 파일의 db_id를 대조합니다. db_id는 같은 호스트에서 파일 장치와 inode를 구분하는 값입니다. 복사본 동일성은 닫힌 백업 파일의 SHA-256으로 확인합니다. 기동 기록을 확인할 수 없으면 서비스 연결은 미검증입니다.

```bash
python3 -B -m mi_service.dbv1.diagnose --legacy-root "$LEGACY_FIXTURE" --legacy-port "$LEGACY_PORT" \
  --api-root "$DB1_FIXTURE" --api-port "$DB1_PORT" --symbol 010060 --as-of 2026-12-17T08:30:00+09:00
PYTEST_DISABLE_PLUGIN_AUTOLOAD=1 PRISM_DISABLE_SIGNAL_PUBLISH=1 python3 tools/dbv1_cycle.py local-001
```

진단기는 지정된 로컬 DB를 읽기 전용으로 열고 실시간 당일 시황의 범위별 원본·근거·요약 연결을 확인합니다. 입력 주소로 접속하지 않습니다. last_receipt와 last_ready는 DB의 최신 상태입니다. 과거 응답에 적용되는 상한은 as_of입니다. 실행 기록은 .local/artifacts/db-refactor/회차명 아래 report.json, collection.log, pytest.log, cases.xml에 남습니다. 같은 회차명은 재사용할 수 없습니다. PNG 시험은 Linux libpng16을 사용합니다.

## 독립 실행 입력

두 세션 모두 자체 회귀 보고서의 build와 fixture에 해당하는 동일 후보를 사용합니다. 네트워크는 시험용 루프백만 허용하고 외부 공급자와 모델은 고정 응답으로 대체합니다. 운영 경로 접근, 실제 인증 정보 사용, 정책·주문·판단 모델 실행을 금지합니다. 실행 주체와 부작용 측정은 독립 실행자가 별도로 확인합니다. 이 저장소의 pytest, 모의 응답, 로그 체크섬만으로 독립 실행을 증명할 수 없습니다.

1. DB Agent는 `test_dbv1_recovery.py::test_checkpoint_input_sequence`의 고정 입력과 `test_dbv1_tcp.py`의 수집 POST 및 상태 GET을 사용합니다. 두 임시 fixture DB의 시계는 2026-12-17 08:30 KST입니다. 정상 DB에 120일봉, 금리 1건, 회사 1건을 보내고 같은 요청을 반복합니다. 별도 복구 DB에서는 첫 요청 중 fred만 두 번 Retry(HTTP_503)한 뒤 같은 키로 복구합니다. 회차별 실제 run_id, status, raw, summaries, sources_called, business_sha를 DB-08.jsonl에 한 줄씩 순서대로 기록합니다. business_sha는 위 시험의 business가 읽은 9개 테이블별 행 digest를 정렬한 사전의 digest입니다.
2. 쓰기 종료 후 복구 DB를 `mi_service.store.backup(root, checkpoint)`로 백업하고 무결성을 확인합니다. 닫힌 mi.sqlite3의 SHA-256을 기록합니다. 외부 시험 러너가 같은 백업을 Store 읽기 전용으로 열고 writer와 worker가 없는 전용 루프백을 제공합니다. 임의로 생성한 시험용 읽기 키만 전달합니다.
3. 별도 Decision Agent 세션은 GET과 응답 기록만 수행합니다. 입력은 tools/dbv1_dryrun.json입니다. SQL이나 DB 파일에 접근하지 않습니다. 외부 러너가 읽기 전후 체크포인트 해시, 감사 수치와 응답을 검사합니다.

```bash
python3 tools/dbv1_get.py tools/dbv1_dryrun.json "$MANIFEST_SHA256" "$PORT" "$EVIDENCE/DB-09.jsonl"
```

## 외부 평가

외부 러너는 각 JSONL 옆에 DB-08.json과 DB-09.json을 둡니다. 기록이 없는 수치는 생략해 미검증으로 남깁니다. 키와 원문은 기록하지 않습니다.

| 필드 | 근거 |
|---|---|
| actor, execution, session | DB Agent 또는 Decision Agent, independent, 서로 다른 실제 세션 ID |
| build, fixture | 동일 후보 보고서의 두 해시 |
| started, finished | 시간대가 있는 ISO 시각. DB-08 종료 후 DB-09를 시작합니다. |
| log_sha, checkpoint | 해당 JSONL 바이트와 동일 SQLite 백업의 SHA-256 |
| checkpoint_after | DB-09에서 읽기 종료 후 측정한 파일 SHA-256 |
| audit | 외부에서 측정한 external_calls, production_writes, orders, policy, decision_model 건수입니다. DB-09는 direct_sql, collection, business_writes도 기록합니다. |

```bash
python3 tools/dbv1_cycle.py integrated-001 --integration "$EVIDENCE"
```

통합 평가 시에만 두 기록이 필수입니다. 자체 시험과 별도 세션을 구분하며, 이전 실패는 보존합니다. 새 빌드는 두 세션을 순서대로 다시 실행해야 합니다. 실제 Luna 문장 품질, 운영 DB와 첫 정기 실행은 이 평가 범위 밖입니다.
