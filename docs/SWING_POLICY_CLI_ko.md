# OCI 연구 정책 보관함

이 명령은 연구 결과를 다시 계산하고 별도 모의 원장에 기록합니다. 운영 실행기는 보관함을 읽지 않습니다. 상태의 R4는 코드에 고정된 정책을 뜻하며 현재 계좌의 실행 여부나 승인 여부를 뜻하지 않습니다. 실전 선택 요청은 종료 코드 4로 거부합니다.

## 실행

WSL의 별도 검토용 작업트리에서 Python 3.11 이상과 Node 22의 내장 SQLite를 사용합니다. 설치가 필요하면 검증한 전용 작업트리의 `tools/swing_policy/prism-swing`만 사용자 bin에 심볼릭 링크로 연결합니다. 링크를 제거하면 서비스 변경 없이 명령만 사라집니다. 배포 작업트리에서 실행하지 않습니다.

```bash
export PRISM_POLICY_RESEARCH="$HOME/prism-work-20261223/research"
cli=./tools/swing_policy/prism-swing
"$cli" policy register "$PRISM_POLICY_RESEARCH/outbox/R4.json" --json
"$cli" policy register "$PRISM_POLICY_RESEARCH/outbox/R4-S8.json" --json
"$cli" policy list --json
"$cli" policy show R4-S8 --json
"$cli" policy status --json
"$cli" policy select 010060 R4-S8 --revision 0 --json
"$cli" policy shadow run --json
"$cli" policy shadow report --json
"$cli" policy rollback 010060 --revision 1 --json
```

처음 선택할 때 번호는 0입니다. 이후에는 status의 revision을 사용합니다. 한국 시간 08시 30분부터 15시 40분까지는 재계산을 시작하지 않습니다. 대기 건은 장외에 같은 파일로 register를 다시 실행합니다. 예약이나 자동 주문은 없습니다. 모의 계산은 15시 41분 이후 실행합니다.

## 입력과 판정

- 64 KiB 이하 일반 JSON 파일만 받습니다. 심볼릭 링크, 중복 키, 알려지지 않은 항목, 비정상 숫자, 경로와 명령 형태의 문구를 거부합니다. `swing-policy-v1` 필드와 범위는 `tools/swing_policy/contract.py`의 validate에 있습니다. 같은 이름은 같은 내용으로만 재등록할 수 있습니다.
- 개발 표본은 OCI 2025-12-23부터 2026-07-10까지입니다. 기존 읽기 전용 분봉 자료와 `PRISM_POLICY_RESEARCH/sig-010060.json`에서 원본 해시, 날짜, 거래일 수, 비용과 두 배 비용의 성적을 재계산합니다. 지정된 개발용 신호 파일의 해시를 먼저 대조합니다. 개발 예시와 같은 방식으로 장중 공백을 건너뛰고 공백 일수를 표시합니다. 단절 구간은 새 자본으로 시작하며 최대 낙폭은 각 구간 중 가장 큰 값입니다. 비상 손절과 6차 손절 폭은 연구 계산의 선택 옵션입니다. 최대 투자 비중은 기존 maxWeight를 사용합니다.
- 첫 예시의 등급은 탈락입니다. 현재 기준 R4와 비상 손절 추가만 다른 R4-S8은 보호 변경으로 분류합니다. 이 등급에는 수익 개선이나 실전 전환의 의미가 없습니다. 단일 종목의 선택 자료만으로는 v2 통과 판정을 내리지 않습니다. 봉인·확인 구간은 열지 않습니다. 수동 6단계 하락폭이나 3거래일 이외의 보유 기간은 엔진 미지원으로만 보관합니다.
- 거래일 달력으로 최근 마감일을 정합니다. 정책별 첫 모의 기록부터 최근 마감일까지의 OCI 모의 입력과 장전 판단으로 두 정책을 같은 초기 자본에서 다시 계산합니다. 이월 보유분을 반영하고 과거 입력의 해시가 달라지면 중단합니다. 날짜·정책별로 한 건만 남깁니다. 실제 체결 원장과는 분리합니다. 입력이 빠지면 이전 날 자료로 대체하지 않습니다.
- 재계산은 별도 Node 프로세스에서 nice 19, 120초, 주소 공간 1 GiB 제한으로 진행합니다. 검증된 전용 개발 신호 폴더만 지정하십시오. 정책 JSON으로 파일이나 명령을 지정할 수 없습니다.

## 저장과 실패 처리

기본 위치는 `~/.local/state/prism-swing-policy/policy.sqlite3`입니다. 폴더 권한은 0700, DB 권한은 0600입니다. 정책 원문, 재계산, 선택 이력, 일별 모의 결과와 작업 기록을 구분합니다. 파일 잠금과 SQLite 트랜잭션을 사용하며 등록된 정책의 내용을 수정하지 않습니다.

종료 코드는 성공 0, 형식 오류 2, 재현 실패 3, 선택 불가 4, 동시 작업 또는 선택 번호 충돌 5, 자료·실행 환경 오류 6입니다. 검사는 `python -B -m pytest --confcutdir=tests -q tests/test_swing_policy_cli.py`와 `node --test research/swing/*.test.mjs`로 실행합니다. Node 검사에서도 가상환경의 python이 PATH에 있어야 합니다.
