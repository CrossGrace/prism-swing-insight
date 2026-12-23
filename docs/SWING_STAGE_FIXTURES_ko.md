# Swing 임시 화면 시험 자료

이 도구는 8285 임시 화면 검증에 쓸 합성 자료를 만듭니다. 실제 Stage와 서비스, 계좌, 승인 파일은 사용하지 않습니다. 생성한 자료는 실제 주문이나 승인에 쓸 수 없습니다.

## 생성

WSL의 별도 작업트리에서 실행합니다. `/tmp` 아래에 소유자만 접근할 수 있는 빈 폴더가 필요합니다.

```bash
root=$(mktemp -d /tmp/prism-stage-fixture-XXXXXX)
python3 -B -m tools.swing_stage_fixtures --scenario before "$root"
```

시나리오는 `before`, `holding`, `halted`, `closed`입니다. 매번 새 빈 폴더를 사용합니다. `practice/<날짜>/` 아래에 상태, 사전점검, 사건 기록을 만들고 `feed/latest.json`에 시세를 만듭니다. 승인 파일, 계좌 식별자, 주문 참조 파일은 만들지 않습니다. 기존 파일과 링크는 덮어쓰지 않습니다.

기본 시각은 한국 시간입니다. 보유와 정지는 09시 이후, 마감은 15시 32분 이후의 시각이 필요합니다. 시험 시각을 지정할 때는 다음과 같이 시간대를 포함합니다.

```bash
root=$(mktemp -d /tmp/prism-stage-fixture-XXXXXX)
python3 -B -m tools.swing_stage_fixtures --scenario closed --at '2026-12-23T16:00:00+09:00' "$root"
```

기존 임시 대시보드의 `PRISM_LIVE_OCI_ROOT`를 `$root/practice`로, `PRISM_FEED_ROOT`를 `$root/feed`로 지정합니다. 시험 시각을 지정했다면 임시 대시보드의 시계도 같은 시각으로 맞춰야 합니다. 이 설정을 정식 Stage나 운영 서비스에 적용하지 않습니다.

## 검증

```bash
PRISM_DISABLE_SIGNAL_PUBLISH=1 python3 -B -m pytest -p no:cacheprovider --confcutdir=tests -q tests/test_swing_stage_fixtures.py
PRISM_DISABLE_SIGNAL_PUBLISH=1 node --test tests/swing-stage-fixtures.test.mjs
```

시험은 합성 기록의 일관성, 실전 화면의 네 상태, 마감 시각과 읽기 전용 패널을 확인합니다. 임시 대시보드를 종료한 뒤 생성한 임시 폴더를 정리합니다.
