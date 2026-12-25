# 정책 보관함과 Policy Lab

매매 정책을 파일로 등록하고, 등록한 정책들을 같은 시세로 매일 나란히 모의투자하는 명령입니다. 주문을 내지 않고, 실전 실행기는 이 보관함을 읽지 않습니다. 실전 정책을 바꾸는 기능도 없습니다.

| 형식 | 대상 | 하는 일 |
|---|---|---|
| `swing-policy-v2` | R5형(사는 간격 여섯 개를 정해 두는 방식) | 매일 장 마감 뒤 나란히 모의투자(**Policy Lab**) |
| `swing-policy-v1` | R4형 | 연구 결과 재계산, 별도 모의 원장. 아래 'R4형 정책' 참고 |

## Policy Lab

지금 실전 정책 R5는 매일 아침 AI가 사는 간격을 정합니다. AI가 정한 간격이 계산식으로 정한 간격보다 나은지는 아직 확인되지 않았습니다. 그래서 두 가지를 매일 같은 시세로 나란히 계산해 둡니다. 화면은 연구 페이지(`/#/research/<종목코드>`)의 'Policy Lab · 나란히 돌리는 정책'입니다.

### 첫 후보

파일은 `tools/swing_policy/candidates/`에 있습니다. 최대 다섯 개까지 등록할 수 있습니다.

| 이름 | 내용 | 종목 |
|---|---|---|
| `R5` | 지금 실전 정책. 여기서 다시 계산하지 않고 이미 있는 R5 모의 장부를 읽어 비교 기준으로 씁니다 | OCI홀딩스 |
| `R5F` | AI 없이 계산식으로 간격을 정합니다. 직전 14거래일 하루 변동폭 평균의 1.127 / 1.405 / 1.743 / 2.18 / 2.735 / 3.421배 내린 가격에서 10%씩 삽니다 | 세 종목 |
| `R5F-MA200` | R5F와 같습니다. 전날 종가가 최근 200거래일 평균보다 높은 날에만 새로 삽니다 | 세 종목 |
| `R5F-5` | R5F와 같은 간격으로 다섯 번만 삽니다. 여섯 번째 가격에 닿으면 모두 팝니다 | 세 종목 |

- 하루 변동폭은 (고가 − 저가) ÷ 종가입니다. 그날 장이 열리기 전에 알 수 있는 값만 씁니다.
- R5F와 R5F-MA200은 여섯 번째를 산 뒤 평균 매수가에서 변동폭의 1.032배(최소 2%, 최대 15%) 내리면 모두 팝니다. 익절은 없고 산 날부터 10번째 거래일 마감 무렵에 모두 팝니다.
- 하루 손실 5%, 누적 손실 10%에서 멈추는 규칙은 실전과 같습니다. 체결 규칙과 비용은 이미 있는 R5 모의 장부와 같습니다(`tools/r5_paper.mjs`).
- R5는 비중과 손절 폭도 AI가 정합니다. 그래서 R5와 R5F의 차이가 모두 간격에서 나온 것은 아닙니다.

### 두 기간을 나누어 봅니다

- **되돌려 본 기간**: 정책을 등록하기 전에 이미 열린 거래일입니다. 지난 시세로 계산한 참고 값이며 근거로 쓰지 않습니다. OCI홀딩스와 에스엘은 2026-09-14, 삼성전자는 2026-07-09부터입니다.
- **등록 뒤**: 등록한 다음에 열린 거래일입니다. 보유 없는 새 장부에서 시작합니다. 이 기간만 근거입니다.
- 끝난 거래가 30건이 안 되면 화면이 '아직 판단할 수 없습니다'라고 알립니다.

### 명령

```bash
prism-swing policy register <파일>      # 등록. 같은 이름은 같은 내용으로만 다시 등록됩니다
prism-swing policy list
prism-swing policy lab run              # 빠진 날까지 이어서 계산. 여러 번 실행해도 됩니다
prism-swing policy lab report           # 정책·종목·기간별 마지막 결과
```

- `lab run`은 08:30~15:40에는 휴일에도 실행하지 않습니다(종료 코드 6). 매일 자동 실행은 평일 17:48입니다(`tools/prism-policy-lab.service`, `.timer`). 네트워크, 증권사, AI를 쓰지 않습니다. 세 종목 전체 계산에 약 12초, 메모리는 약 170MB입니다.
- 등록한 정책은 '모의 전용'입니다. `policy select`로 고를 수 없습니다(종료 코드 4).

### 자료가 모자랄 때

- 그날 마지막 분봉이 아직 없으면 그 전날까지만 계산하고 `WAITING`과 종료 코드 6을 돌려줍니다. 다음 실행이 이어서 계산합니다. 빠진 값을 0이나 이전 값으로 채우지 않습니다.
- 직전 14거래일 가운데 하루라도 고가·저가를 모르거나 봉인 기간이면 그날은 간격을 계산하지 않고 사지 않습니다. OCI홀딩스와 에스엘은 9월 14일부터 13거래일이 그렇습니다.
- 봉인 기간은 `registry.json`에서 읽고, 그 가격은 어떤 계산에도 들어가지 않습니다. 계산할 날이 봉인 기간과 겹치면 멈춥니다. 200거래일 평균은 봉인 기간을 건너뛰고 앞쪽 거래일로 200개를 채웁니다.
- 확인된 일봉이 없는 날(예: 2025-12-29 배당락일)은 그날 분봉의 고가·저가·종가를 씁니다.
- AI 간격(`ai`)을 쓰는 정책은 그날 아침에 저장된 계획이 있을 때만 삽니다. 계획이 없는 날은 사지 않고 '아침 계획이 없음'으로 적습니다.

### 결과를 고치지 않습니다

정책·종목·거래일마다 한 줄을 추가만 합니다. 시세가 나중에 바로잡혀 결과가 달라지면 `revision`을 하나 올려 새 줄을 적고 처음 결과도 남깁니다. 저장소가 수정과 삭제를 거부합니다. 화면은 다시 계산한 날 수를 보여 줍니다.

### 화면과 API

`GET /api/gui/v1/policy-lab?ticker=<6자리>`가 등록한 정책, 두 기간의 결과, 다음 매수 간격, R5와 R5F의 같은 날 비교를 돌려줍니다. 읽기 전용입니다. 저장소가 없으면 `missing`이고 화면은 한 줄로 알립니다. 현금과 주식 수는 보내지 않습니다.

### 설치

배포가 끝난 릴리스 폴더에서 한 번만 합니다. `<릴리스>`는 배포 폴더, `<커밋>`은 그 폴더의 전체 커밋 해시입니다.

1. 명령을 만듭니다. `~/.local/bin/prism-swing`(권한 700):

   ```bash
   #!/bin/bash
   set -euo pipefail
   umask 077
   export TZ=Asia/Seoul PRISM_DISABLE_SIGNAL_PUBLISH=1 PYTHONDONTWRITEBYTECODE=1
   export PATH="$HOME/.local/share/prism-swing/venv/bin:$HOME/.local/lib/node-v22.24.0/bin:/usr/bin:/bin"
   exec "<릴리스>/tools/swing_policy/prism-swing" "$@"
   ```

2. 후보를 등록합니다. `R5F-MA200`과 `R5F-5`는 `R5F` 다음에 등록합니다. **등록 시각부터 '등록 뒤'를 셉니다.** 거래일 09:00 전에 등록하면 그날부터입니다.

   ```bash
   for id in R5 R5F R5F-MA200 R5F-5; do
     prism-swing policy register <릴리스>/tools/swing_policy/candidates/$id.json
   done
   ```

3. 15:40이 지난 뒤 `prism-swing policy lab run`을 두 번 실행합니다. 두 번 모두 종목마다 `"status":"OK"`이고, 두 번째는 `"added":0`이어야 합니다.
4. `tools/prism-policy-lab.service`와 `.timer`를 `~/.config/systemd/user/`에 복사하고, `prism-policy-lab.service.d/release.conf`에 릴리스 폴더와 커밋 확인을 적습니다. 형식은 `prism-symbol-days.service.d/release.conf`와 같습니다. 그다음 타이머를 켭니다.
5. 화면 파일 `/gui/lab-view.mjs`와 API 주소를 사설 프록시의 허용 목록에 넣습니다. **빠지면 사설 주소에서 화면 전체가 열리지 않습니다.** 확인은 `prism-watch verify <종목코드>`입니다.

타이머를 설치하면 상태 화면의 운영 서비스가 이 작업의 실패를 '나란히 모의'로 알립니다. 끌 때는 타이머만 끄면 됩니다. 이미 적은 결과와 다른 서비스에는 영향이 없습니다.

### `swing-policy-v2` 파일 형식

`contract`, `id`, `parent`, `tickers`, `createdAt`, `rules`, `note`만 받습니다. 모르는 항목, 범위를 벗어난 숫자, 경로나 명령 모양의 글은 거부합니다. 검사 코드는 `tools/swing_policy/contract.py`의 `validate_ladder`입니다.

| `rules` 항목 | 값 |
|---|---|
| `distances` | `ai`(그날 아침 저장된 AI 계획) 또는 `range`(변동폭 계산식) |
| `multiples` | `range`일 때 커지는 숫자 여섯 개(0.1~20). `ai`면 `null` |
| `weights` | 비중(%) 정수 여섯 개, 합계 100 이하. `sixthIsStop`이면 다섯 개 |
| `stopMultiple`, `stopFrom` | 손절 폭의 변동폭 배수, 손절을 켜는 단계(1 또는 6). `sixthIsStop`이면 둘 다 `null` |
| `holdDays` | 보유 거래일 2~10 |
| `ma200` | `true`면 전날 종가가 200거래일 평균보다 높은 날에만 새로 삽니다 |
| `sixthIsStop` | `true`면 다섯 번만 사고 여섯 번째 가격에서 모두 팝니다 |

`ai`에서 `weights`, `stopMultiple`, `stopFrom`, `holdDays`를 `null`로 두면 AI 계획의 값을 그대로 씁니다. 이름 `R5`는 실전 정책과 똑같은 규칙일 때만 등록됩니다.

## R4형 정책(`swing-policy-v1`)

전부터 있던 방식입니다. 연구 자료 폴더가 있는 검토용 작업트리에서 실행합니다. Python 3.11 이상과 Node 22의 내장 SQLite를 사용합니다. Policy Lab은 이 정책을 계산하지 않습니다.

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

### 입력과 판정

- 64 KiB 이하 일반 JSON 파일만 받습니다. 심볼릭 링크, 중복 키, 알려지지 않은 항목, 비정상 숫자, 경로와 명령 형태의 문구를 거부합니다. `swing-policy-v1` 필드와 범위는 `tools/swing_policy/contract.py`의 validate에 있습니다. 같은 이름은 같은 내용으로만 재등록할 수 있습니다.
- 개발 표본은 OCI 2025-12-23부터 2026-07-10까지입니다. 기존 읽기 전용 분봉 자료와 `PRISM_POLICY_RESEARCH/sig-010060.json`에서 원본 해시, 날짜, 거래일 수, 비용과 두 배 비용의 성적을 재계산합니다. 지정된 개발용 신호 파일의 해시를 먼저 대조합니다. 개발 예시와 같은 방식으로 장중 공백을 건너뛰고 공백 일수를 표시합니다. 단절 구간은 새 자본으로 시작하며 최대 낙폭은 각 구간 중 가장 큰 값입니다. 비상 손절과 6차 손절 폭은 연구 계산의 선택 옵션입니다. 최대 투자 비중은 기존 maxWeight를 사용합니다.
- 첫 예시의 등급은 탈락입니다. 현재 기준 R4와 비상 손절 추가만 다른 R4-S8은 보호 변경으로 분류합니다. 이 등급에는 수익 개선이나 실전 전환의 의미가 없습니다. 단일 종목의 선택 자료만으로는 v2 통과 판정을 내리지 않습니다. 봉인·확인 구간은 열지 않습니다. 수동 6단계 하락폭이나 3거래일 이외의 보유 기간은 엔진 미지원으로만 보관합니다.
- 거래일 달력으로 최근 마감일을 정합니다. 정책별 첫 모의 기록부터 최근 마감일까지의 OCI 모의 입력과 장전 판단으로 두 정책을 같은 초기 자본에서 다시 계산합니다. 이월 보유분을 반영하고 과거 입력의 해시가 달라지면 중단합니다. 날짜·정책별로 한 건만 남깁니다. 실제 체결 원장과는 분리합니다.
- 당일 마감 입력, 장전 계획 또는 상태가 없거나 분봉이 불완전하면 저장하지 않고 `PENDING`과 종료 코드 6을 반환합니다. 입력이 정상으로 도착하면 당일 다시 실행할 수 있습니다. 장전 계획이 08시 50분 이상에 완료되면 `PLAN_LATE`, 분봉 범위가 불완전하면 `CLOSE_INCOMPLETE`, 장전 판단 작업이 끝나지 않았거나 실패로 남아 있으면 `PLAN_UNFINISHED`입니다. 첫 모의 기록이 생기기 전의 대기일은 구간에 넣지 않으며 누락으로도 남기지 않습니다.
- 지난 거래일의 미계산 입력이 누락되거나 늦거나 불완전하면 날짜와 사유를 `GAP`으로 기록하고 구간을 끊습니다. 다음 정상 거래일부터 새 자본으로 시작하며 누락일을 0이나 이전 값으로 채우지 않습니다. 늦게 들어온 자료도 기존 누락 기록을 바꾸지 않습니다.
- 이미 계산한 입력이 없어지거나 바뀌면 누락으로 바꾸지 않고 중단합니다. 형식 오류, 링크, 해시 불일치도 중단 사유입니다. 기존 결과와 해시는 덮어쓰지 않습니다. 새 기록에는 결과 자체의 해시도 저장합니다. 연속 휴장일은 거래일이 아니므로 누락으로 기록하지 않습니다.
- 재계산은 별도 Node 프로세스에서 nice 19, 120초, 주소 공간 1 GiB 제한으로 진행합니다. 검증된 전용 개발 신호 폴더만 지정하십시오. 정책 JSON으로 파일이나 명령을 지정할 수 없습니다.

## 저장과 실패 처리

기본 위치는 `~/.local/state/prism-swing-policy/policy.sqlite3`입니다. 폴더 권한은 0700, DB 권한은 0600입니다. 정책 원문, 재계산, 선택 이력, 일별 모의 결과와 작업 기록을 구분합니다. 매일 백업에 `policy.sqlite`로 들어가고 D드라이브 사본에도 들어갑니다. 파일 잠금과 SQLite 트랜잭션을 사용하며 등록된 정책의 내용을 수정하지 않습니다.

종료 코드는 성공 0, 형식 오류 2, 재현 실패 3, 선택 불가 4, 동시 작업 또는 선택 번호 충돌 5, 자료·실행 환경 오류 6입니다. 검사는 `python -B -m pytest --confcutdir=tests -q tests/test_swing_policy_cli.py tests/test_swing_policy_lab.py`, `node --test tests/gui-policy-lab.test.mjs`, `node --test research/swing/*.test.mjs`로 실행합니다. Node 검사에서도 가상환경의 python이 PATH에 있어야 합니다.
