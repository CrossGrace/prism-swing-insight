# 상시 승인 상태의 Swing 배포 검사

이 절차는 상시 승인이 유효한 상태에서 매매 규칙을 그대로 두는 배포를 위한 것입니다.
규칙이 바뀌는 배포는 아래 "매매 규칙이 바뀌는 배포"의 조건을 더 지켜야 합니다.
유효한 상시 승인이 없는 동안에도 같은 절차로 배포할 수 있으며, 계좌·미체결·보유 수량 대조는 똑같이 합니다.
실전 주문, 승인 변경, 예약 변경을 수행하는 도구는 제공하지 않습니다.
배포 자체는 별도 승인과 [기존 WSL 절차](LOCAL_RELEASE_DEPLOYMENT_ko.md)가 필요합니다.

## 확인하는 항목

- 거래일 달력의 확인 범위와 한국 시각을 사용합니다. 거래일에는 15시 45분 이후
  또는 08시 이전만 허용합니다. 특별 장 마감일에는 마감 15분 뒤부터 허용합니다.
- 실전·연습 실행기가 모두 중지돼 있어야 합니다. 상시 승인과 해제 상태는
  기존 승인 검증기를 사용합니다. 승인에 묶이는 규칙 파일은 모두 기존 버전과 내용이 같아야 합니다.
  정책 파일 네 개와 `tools/swing_live_r5.py`·`tools/r5_session.py`·`tools/r5_packet.py`·
  `tools/swing_live_r6.py`·`tools/swing_live_r7.py`·`tools/swing_morning.py`이며, 지금 승인과 관계없는
  파일도 봅니다. 승인 검증기는 새로 사지 않는 날의 목록과 손실 한도 같은 값도 승인할 때와
  같은지 봅니다. 미리 이름을 적지 않은 것이 다르면 전환을 멈춥니다.
  승인한 뒤에 정한 쉬는 날(`laterNoBuyDates`)은 신규 매수를 멈추기만 하고 승인에 기록되지 않으므로 대조하지 않습니다.
- 실제 전환 직전에 기존 조회 전용 증권사 경로로 계좌 연결, 미체결과 보유 수량을
  대조합니다. 계좌 전체 미체결은 0이어야 합니다. 조회 오류와 달라진 결과는 차단합니다.
- 주식을 보유한 채로 배포할 수 있습니다. 증권사 수량과 평균 매수가가 실행기 기록과
  같고, 새 버전이 기존 장부를 다시 읽은 수량·매수 단계·평균 매수가도 기록과 같아야
  합니다. 다음 거래일에는 새 버전이 같은 장부에서 보유분을 이어서 관리합니다.
  정지 기록, 결과를 모르는 주문, 다른 장부의 보유분이 있으면 차단합니다.
- 전환 직전에 승인과 모든 날짜별 기록의 이름·바이트 해시를 비공개 증거 파일에
  저장하고 전환 중과 전환 후에 다시 대조합니다. 증거 파일은 원본 상태 폴더와
  코드 작업트리 밖의 비공개 폴더에 한 번만 생성합니다.
- 전환 후 실전 예약은 활성·사용, 연습 예약은 비활성·사용 안 함 상태여야 합니다.
  실전 실행기의 작업 경로와 시작 명령, 실제 Git 버전도 새 버전과 대조합니다.
- 모의 장부는 기존 원본과 잠금 검사를 유지합니다. 새 자료의 날짜는 실제 달력
  날짜로 검사하므로 2027년 이후에도 허용됩니다. 미래 날짜, 과거 삭제와
  허용 목록 밖의 과거 수정은 차단합니다.
- 새로 사지 않는 날이 새 버전에서 **줄기만 했으면** 전환을 멈추지 않지만 승인은 끝납니다.
  사용자가 다시 승인하기 전에는 새로 사지 않고 가진 주식만 관리합니다.

## 새 wave 생성

이 저장소의 생성기는 기존 wave를 읽기만 합니다. 기존 wave의 완료 SHA를 확인하고
새 디렉터리만 생성합니다. 기존 생성 스크립트의 실전 중지·시작 파일은 필요하지
  않으며 생성하지 않습니다. 기존 설정이나 서비스를 이 단계에서 바꾸지 않습니다.

아래 변수에는 해당 환경에서 확인한 경로와 번호를 지정합니다.

- `WAVE_ROOT`는 기존 wave들의 상위 폴더입니다.
- `OLD_WAVE`는 마지막 검증을 마친 wave 번호입니다.
- `GUARD_REPO`는 배포할 정확한 SHA의 깨끗한 별도 작업트리입니다.
- `MIGRATION_DIR`는 기존 검증된 모의 장부 이관 검사 코드 폴더입니다.
  `publish.py`의 해시를 기존 승인된 이관 절차의 고정 해시와 먼저 대조합니다.
- `GUARD_OPS_SOURCE`는 원본 `guard-ops.py`의 읽기 전용 경로입니다.
  생성기는 원본의 고정 SHA-256을 검증하고 새 wave에만 수정된 사본을 만듭니다.
- `RUNNER`는 기존 절차가 확인한 Python 실행 파일입니다.
- 연구 예약을 처음 설치하는 경우에만 `--new-timer prism-kis-research`를 사용합니다.
  기존 연구 예약은 이 옵션 없이 현재 내용과 버전을 검사합니다.

```bash
(
  cd "$GUARD_REPO"
  PRISM_DISABLE_SIGNAL_PUBLISH=1 PYTHONDONTWRITEBYTECODE=1 \
    "$RUNNER" -B -m tools.swing_wave_adapter \
    --root "$WAVE_ROOT" --from-wave "$OLD_WAVE" \
    --repo "$GUARD_REPO" --migration "$MIGRATION_DIR" \
    --guard-ops "$GUARD_OPS_SOURCE" --new-timer prism-kis-research
)
```

생성기는 이전 wave의 코드만 복사하고 버전 경로·설정 고정 이름을 함께 갱신합니다.
실전·연습 서비스 정의는 기존 `tools.swing_services.units`가 새 SHA로 렌더링합니다.
준비 시 기존 서비스 경로를, 전환 시 새 경로와 SHA를 다시 검사합니다.
이관 검사 코드와 새 wave의 운영 검사 사본은 실행 전에 해시를 다시 확인합니다.
실전 예약은 활성·사용, 연습 예약은 비활성·사용 안 함이어야 승격할 수 있습니다.
원본 검사에서 이 예약 조건만 교체하며 나머지 검사는 유지합니다.

연구 예약을 처음 설치할 때 준비 단계는 기존 서비스와 타이머 및 연구 설정
경로가 비어 있는지 확인합니다. 기존 항목은 prior 사본과 대조합니다.
연구 서비스의 자료 경로는 기존 자료 보관 서비스의 유효한 설정에서 가져옵니다.
전환 직전 같은 검사를 다시 하며 새 서비스의 작업 경로, SHA, 설정, 타이머 상태를
확인합니다. 새 타이머는 사후 검사가 끝난 뒤에만 활성화합니다. 기존 연구 예약은
서비스와 타이머를 함께 확인하고 기존 설치를 덮어쓰지 않습니다.

## 승인된 배포 시 순서

1. 별도 배포 승인이 있고 최신 main의 모든 검사와 해당 SHA 산출물이 확인됐는지
   기존 절차로 확인합니다. 이전 release와 새 SHA 사이에 규칙 파일이나 값이
   변경됐으면 "매매 규칙이 바뀌는 배포"의 조건을 갖추지 않은 한 중단합니다.
2. 생성된 새 wave의 `prepare.sh`로 기존 설정을 확인하고 스냅샷을 만듭니다.
   새 wave의 `final.sha`에는 검증한 main의 전체 SHA를 한 번만 기록합니다.
   기존 wave나 운영 설정을 수정하지 않습니다.
3. 새 wave의 `run-step.sh stage`와 `run-step.sh configure`를 순서대로 실행합니다.
   Stage 검사와 새 서비스 정의 검사가 실패하면 멈춥니다.
4. 승인된 시간에 새 wave의 `go.sh`를 실행합니다. 이 스크립트는 정확한 SHA의
   배포 검사와 예약 작업 시간대를 확인한 뒤 전환과 사후 검사를 한 번 진행합니다.
   실패하거나 응답이 불명확하면 재실행하기 전에 실제 release와 실행 상태를
   확인합니다. 기존 증거 파일을 지워 검사를 다시 통과시키지 않습니다.

`SWING_GUARD_BLOCKED` 또는 `SWING_BOOKS_BLOCKED`가 나오면 전환을 멈춥니다.
증거 파일과 원본은 비공개로 보관합니다. 실제 주문으로 시험하거나 승인 파일을
옮기지 않습니다.

## 매매 규칙이 바뀌는 배포

승인에 묶인 규칙 파일이나 값을 고쳐야 하고 사용자가 그 변경에 동의했을 때만 사용합니다.

- 바뀌는 것의 이름을 새 wave의 `rule-changes` 파일에 쉼표로 이어 한 줄로 적습니다. 파일은 저장소
  안의 경로로, 값은 `rule:funding`, `rule:dayLoss`, `rule:totalLoss`, `rule:noBuyDates`,
  `rule:emergency`로 적습니다. 예를 들면 `tools/r5_session.py,rule:noBuyDates`입니다.
  검사를 직접 실행할 때는 같은 내용을 `--changes`에 적습니다.
- 이름은 실제로 바뀐 것과 정확히 같아야 합니다. 빠진 이름이 있어도, 바뀌지 않은 것의 이름이 있어도
  멈춥니다. 규칙 파일을 지우는 배포는 이름을 적어도 할 수 없습니다. 전환을 시작한 뒤에는
  `rule-changes`를 고치지 않습니다.
- 바뀐 규칙에 묶인 승인은 새 버전과 맞지 않게 되어 이 배포로 끝납니다. 검사는
  `SWING_GUARD_ENDS` 뒤에 끝나는 승인의 종목과 방식을 적습니다. 승인 파일은 고치지 않습니다.
- 새로 사는 일은 사용자가 `prism-swing live approve`에서 문구를 직접 입력해야만 다시 시작됩니다.
  그 전에는 새로 사지 않습니다. 보유한 주식은 그동안에도 규칙대로 관리하고 팝니다.
- 거래일 0시부터 8시까지는 승인이 끝나는 전환을 시작할 수 없습니다. 사용자가 제때 다시
  승인하기 어렵기 때문입니다. 장이 끝난 뒤나 휴장일에 합니다.
- 이전 버전과도 맞지 않던 승인, 손상된 승인이 있으면 이름을 적어도 멈춥니다.

## 단계별 확인과 복구

아래 명령은 승인된 운영자가 실패 위치를 확인할 때 사용합니다. `WAVE`는 새 wave,
`SYS`는 해당 사용자의 systemd 설정 폴더, `PROD`는 확인하려는 버전 작업트리입니다.
`old`와 `sha`는 각각 이전과 후보 전체 SHA입니다. 기존 승인과 거래 원장은
수정하거나 되돌리지 않습니다. 경로와 SHA는 해당 wave의 증거와 대조합니다.

### 승격 전

생성·준비·검사 실패 시 승격과 전환을 실행하지 않습니다. 기존 운영을 유지하고
실패한 원인과 스냅샷을 확인합니다.

```bash
test ! -e "$WAVE/promoted"
(cd "$WAVE/prior" && sha256sum --quiet -c "$WAVE/proof/prior-sha")
git -C "$PROD" rev-parse HEAD
git -C "$PROD" status --short
git -C "$PROD" ls-remote origin refs/heads/release
systemctl --user show prism-oci-live.timer prism-oci-practice.timer -p Id -p ActiveState -p UnitFileState
```

실전 예약은 활성·사용, 연습 예약은 비활성·사용 안 함인지 확인합니다.
불일치하면 승격을 멈춥니다. 승인을 바꾸거나 예약 상태를 임의로 고치지 않습니다.

### 승격 후, 설치 전

승격 결과가 불분명하면 원격 release와 `promoted`를 먼저 비교합니다.
원격이 새 SHA라면 승격을 다시 실행하지 않습니다.

```bash
cat "$WAVE/promoted"
git -C "$PROD" ls-remote origin refs/heads/release
(cd "$WAVE/prior" && sha256sum --quiet -c "$WAVE/proof/prior-sha")
systemctl --user show prism-approved-release-dashboard.service -p WorkingDirectory -p ExecCondition -p ExecStart
systemctl --user show prism-kis-research.service prism-kis-research.timer -p LoadState -p FragmentPath -p DropInPaths -p ActiveState -p UnitFileState
```

설치되지 않은 상태라면 기존 실행을 보존합니다. 승격한 release와 기존 시작 조건이
충돌할 수 있으므로 이전 서비스를 임의로 재시작하지 않습니다. 충돌 시 기존
프로세스를 유지하고 [기존 복구 절차](LOCAL_RELEASE_DEPLOYMENT_ko.md)에 따라
검증한 복구 커밋을 순방향 반영합니다.

### 설치 후, 대시보드 재시작 전

재시작을 중단하고 prior 스냅샷, 설치 파일, 버전 고정 설정을 대조합니다.

```bash
(cd "$WAVE/prior" && sha256sum --quiet -c "$WAVE/proof/prior-sha")
cat "$WAVE/paths.tsv"
systemctl --user show prism-approved-release-dashboard.service -p WorkingDirectory -p ExecCondition -p ExecStart -p DropInPaths
cmp "$WAVE/prior/prism-oci-live.service" "$SYS/prism-oci-live.service"
```

마지막 `cmp`의 차이는 설치 진행 여부를 확인하는 단서입니다. 변경된 파일은
설치본이 해당 wave의 candidate와 일치하는지도 확인합니다. 스냅샷이나 설치본이
예상과 다르면 덮어쓰지 않고 중단합니다.

복구 권한이 있는 운영자는 다음 순서로 이전 설정을 복원합니다.

1. 이번에 새로 만든 연구 타이머가 활성이라면 먼저 중지하고 비활성화합니다.
   이전부터 있던 연구 타이머는 변경하지 않습니다.
2. 이번 wave가 만든 버전 고정 드롭인을 candidate와 대조한 뒤 해당 파일만 제거합니다.
   `paths.tsv`의 이전 드롭인은 보존합니다.
3. 설치된 서비스 파일이 candidate와 일치하는 경우에만 `prior`의 같은 파일로
   복원합니다. 새 연구 서비스·타이머와 `archive.conf`는 이전에 없었고 이번
   candidate와 일치하는 경우에만 제거합니다. 다른 파일은 보존합니다.
4. `prior/watch`와 관련 링크의 기존 대상을 대조하고 이번에 변경된 항목만
   이전 값으로 복원합니다. 이후 systemd를 다시 읽히고 유효한 경로와 SHA를 확인합니다.
5. 이전 시작 조건과 원격 release가 호환되는 것을 확인한 뒤 영향받은 서비스만
   재시작합니다. 호환되지 않으면 기존 프로세스를 보존하고 위 순방향 복구 절차를 따릅니다.

파일별 대조와 복원은 다음처럼 범위를 한정합니다. `UNIT`에는 확인한 서비스 이름만
지정하며 각 비교가 성공한 경우에만 다음 명령으로 진행합니다.

```bash
cmp "$WAVE/candidate/$UNIT.service" "$SYS/$UNIT.service"
test -f "$WAVE/prior/$UNIT.service"
install -m600 "$WAVE/prior/$UNIT.service" "$SYS/$UNIT.service"
systemctl --user daemon-reload
systemctl --user show "$UNIT.service" -p WorkingDirectory -p ExecCondition -p ExecStart -p DropInPaths
```

새 버전이 예약 시각을 바꿨으면 같은 이름의 `.timer`도 `candidate`와 같은지 본 뒤 `prior`의 것으로
되돌리고, 다음 실행 시각이 이전 예약과 맞는지 확인합니다.

```bash
cmp "$WAVE/candidate/$UNIT.timer" "$SYS/$UNIT.timer"
test -f "$WAVE/prior/$UNIT.timer"
install -m600 "$WAVE/prior/$UNIT.timer" "$SYS/$UNIT.timer"
systemctl --user daemon-reload
systemctl --user show "$UNIT.timer" -p ActiveState -p UnitFileState -p NextElapseUSecRealtime
```

### 사후 검사 실패

`local-post-ok`가 없거나 검사 결과가 불명확하면 새 예약을 활성화하지 않습니다.
이미 이번에 새로 활성화한 연구 예약이 있다면 상태와 소유한 설치 파일을 확인하고
위 복구 순서를 적용합니다. 실전 예약과 승인·원장은 그대로 유지합니다.

```bash
test -e "$WAVE/activated" && cat "$WAVE/activated"
test ! -e "$WAVE/local-post-ok"
systemctl --user show prism-oci-live.timer prism-oci-practice.timer prism-kis-research.timer -p Id -p ActiveState -p UnitFileState
systemctl --user show prism-approved-release-dashboard.service -p WorkingDirectory -p ExecCondition -p ExecStart -p DropInPaths
```

한국 시각 07시 30분까지 사후 검증을 완료하지 못하면 이전판 복구를 시작합니다.
위 스냅샷 대조와 복구 순서를 적용하고 이전 실행 경로, 화면, 예약 상태를 다시
확인합니다. 원격 release 조건이 이전판 시작을 막으면 검사를 우회하지 않고
기존 프로세스를 유지하며 검증된 순방향 복구를 진행합니다.
