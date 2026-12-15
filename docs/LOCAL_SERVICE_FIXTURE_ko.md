# 로컬 서비스 fixture seam

## Stage 1 경계

`deploy/local-service-fixture.mjs`는 명시적 `synthetic-fixture` 모드에서만 동작하는 로컬 수명주기 seam입니다. `start`는 기존 `server/local-dashboard.mjs`와 별도 Node collector stub을 함께 띄우고, `status`는 둘의 생존과 dashboard loopback 응답을 확인하며, `stop`은 둘 다 종료합니다. 같은 임시 루트에서 두 번째 `start`는 기존 PID를 재사용합니다. 종료 뒤 다시 시작할 때는 저장된 PID와 실행 파일·fixture token을 확인해 남은 자식만 정리합니다.

자동 수집의 소유자는 GitHub Actions가 아니라 로컬 app service로 두는 방향입니다. 이 stage는 offline fixture worker까지만 시작하며 기존 collector는 호출하지 않습니다.

시작은 `/tmp` 아래의 새 전용 디렉터리만 허용합니다. Dashboard에는 그 아래 `storage/`만 `PRISM_STORAGE_ROOT`로 전달합니다. 기본 모드에서 Collector stub은 테스트 fixture와 고정 KST 시각을 읽고 상태 JSON만 씁니다. 외부 시세·모델·브로커 요청, 실제 collector 호출, 주문, 운영 DB 접근은 없습니다. `build`는 worker를 시작하지 않습니다. 수명주기 테스트는 격리된 worker를 직접 시작합니다. Stage 1에는 운영 타이머가 없습니다.

```bash
node deploy/local-service-fixture.mjs start \
  --mode synthetic-fixture \
  --root /tmp/prism-local-service-fixture \
  --clock 2026-12-15T08:00:00+09:00 \
  --fixture tests/fixtures/local-service-fixture/on-time.json \
  --port 0
node deploy/local-service-fixture.mjs status --mode synthetic-fixture --root /tmp/prism-local-service-fixture
node deploy/local-service-fixture.mjs stop --mode synthetic-fixture --root /tmp/prism-local-service-fixture
```

## 08:00 KST 판정 계약

현재 코드는 타이머를 등록하지 않습니다. `schedule.mjs`는 fixture 모드에서만 호출하는 순수 판정 함수입니다.

- 판정 기준은 해당 거래일 08:00 KST입니다. 서비스/저장소/필수 입력이 준비되고, 해당 날짜에 이미 실행한 기록이 없어야 합니다.
- 08:00 전에 시작하면 `waiting`입니다. 정확히 08:00에 모든 선행 조건과 입력이 유효하면 synthetic fixture를 선택하고 `preopen`으로 판정합니다.
- 08:00에 선행 조건 또는 필수 입력이 없으면 그 날짜는 `missed_slot`입니다. 뒤늦은 재시도나 다음 실행에서의 소급 보정은 하지 않습니다. 해당 날짜가 이미 처리됐다면 `already_run`으로 중복 실행하지 않습니다.
- 08:00 이후 시작은 `missed_slot`입니다. 입력의 `availableAt`이 08:00보다 늦거나 출처 phase가 `late`이면 `blocked_late_input`/`late`로 남기며 `preopen`으로 표시하지 않습니다.
- KST는 UTC+09:00으로 고정합니다. fixture clock과 fixture 데이터는 `synthetic-fixture` 외 모드에서 허용하지 않습니다.

## LC01/LC02 연결 전 계약

이 commit은 기존 collector와 app entrypoint, routes, systemd/WSL startup 설정을 수정하지 않습니다. 실 collector 연결이 필요해지면 별도 검토에서 다음 계약을 확정한 뒤 이 seam 안의 adapter로 제한합니다.

- 시작·정지의 단일 소유자는 로컬 서비스 supervisor이고, collector는 dashboard와 분리된 자식 프로세스입니다.
- 한 거래일의 idempotency key와 영속 `already_run` 기록을 사용하고, 입력 출처·`availableAt`·phase를 보존합니다. 08:00 선행 조건 실패는 `missed_slot`, 늦은 입력은 `late`로 기록합니다.
- 선택한 저장 경로, 최소 읽기·쓰기 권한, health 신호, 종료·재시작·고아 프로세스 복구를 격리 DB와 fixture로 검증합니다.
- 기존 collector는 승인된 readiness 및 cutover 전까지 rollback 경로로 유지합니다. GitHub Actions, 운영 timer/unit 등록, 실제 collection은 이 stage에 포함하지 않습니다.

## LC03 격리 원장 테스트

위 시작 명령에 `--ledger synthetic-test`를 추가하면 작업자가 임시 루트의
`storage/4_local_database/prism.sqlite`에 합성 실행 기록을 저장합니다. 기본 모드의 작업자는
상태 JSON만 씁니다. 실행 중에는 기존 프로세스를 재사용하므로 모드를 바꾸려면 먼저 정지합니다.

- 고정된 08시 슬롯과 종목을 키로 사용합니다. 정시, 지연, 실행 누락 판정을 한 번만 저장합니다.
  대기 중에는 기록하지 않습니다. 재시작하면 최초 기록의 출처와 판정을 유지합니다.
- DB 기록 실패나 출처 충돌 시 시작에 실패합니다. 같은 시각으로 다시 시작해 재시도를 검증합니다.
  `databaseWrites`는 이번 작업자가 추가한 실행 기록 수입니다.
- `observed=false`로 기록하며 실측 스냅샷을 생성하지 않습니다. 외부 수집, 운영 전환과 배포는 포함하지 않습니다.
- Node.js 22.24.0과 Linux 루프백 환경에서 `node tests/local-service-fixture.test.mjs`와
  `node tests/local_service_persistence_recovery.test.mjs`로 검증합니다.
