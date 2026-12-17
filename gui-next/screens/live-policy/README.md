# S8 · 실전투자 정책 초안 화면

S8는 합성 모의정책 버전과 허구 별칭을 연결해 입력, 적용 조건, 검증 결과와 변경 차이를 검토하는 화면 모듈입니다. 이 화면은 조회 API도 호출하지 않습니다. 입력은 호출자가 주입하는 S8 합성 fixture뿐이며, 초안 변경내역은 현재 mount 인스턴스의 메모리에만 있습니다.

화면은 정책을 실제 적용하거나 활성화하지 않고, 주문·계좌·잔고에 접근하지 않으며, 브라우저 저장소나 서버에 쓰지 않습니다. `메모리 초안에 추가`는 S8 화면 내 기록만 갱신합니다. `destroy()`를 호출하면 그 기록도 버립니다.

## S10 가져오기와 mount 예시

S10 통합 시 전용 빈 요소를 마련하고 화면 수명주기를 연결합니다. 통합 전에는 이 모듈을 개별적으로 mount해도 기존 셸의 메뉴나 라우트에는 나타나지 않습니다.

```js
import {
  LIVE_POLICY_STYLESHEET,
  mountLivePolicy,
} from '../screens/live-policy/index.mjs';
import {S8_SYNTHETIC_FIXTURE} from '../screens/live-policy/fixtures.mjs';

const style = document.createElement('link');
style.rel = 'stylesheet';
style.href = LIVE_POLICY_STYLESHEET;
document.head.append(style);

const livePolicy = mountLivePolicy({
  root: document.querySelector('[data-screen="live-policy"] [data-s8-mount]'),
  fixture: S8_SYNTHETIC_FIXTURE,
});

// S10이 화면을 닫을 때:
livePolicy.destroy();
style.remove();
```

`root`는 S8 전용 요소여야 합니다. 한 root에는 한 인스턴스만 mount할 수 있고, 화면 교체 전에 `destroy()`를 호출합니다. 모듈은 stylesheet를 직접 붙이지 않으므로 host가 링크를 추가·제거합니다. `destroy()`는 위임된 `change`·`click` listener를 해제하고 해당 root만 비웁니다.

## 입력 계약

현재 S5는 run에 `policyVersion` 식별자를 기록하지만, S0 계약에는 정책 정의·입력 객체와 정책 목록 API가 없습니다. S5 화면도 정책 정의를 `unavailable`로 표시합니다. S7 handoff도 기본 정책 입력 객체가 공통 `RunDetail`에 없다고 명시합니다. 따라서 아래는 기존 S5 record 형식이라고 주장하지 않는 **S8 전용 합성 fixture interface**입니다. 필드 이름 `policyVersion`만 S5 run 식별자와 맞춥니다.

```js
{
  fixtureId: 's8-synthetic-policy-fixture-v1',
  sourceState: 'synthetic',
  policyVersions: [{
    policyVersion: 'paper-synthetic-kr-v1',
    label: '합성 모형 · v1',
    market: 'KR', // 'KR' | 'US'
    sourceState: 'synthetic',
    inputs: [{
      inputId: 'entry-profile-a',
      label: '진입 프로필',
      value: 'SYNTH-KR-ENTRY-A',
    }],
  }],
  fictionalAliases: [{
    aliasId: 'fictional-kr-alpha',
    label: '가상 모의 별칭 · KR Alpha',
    market: 'KR',
    fictional: true,
  }],
  conditionOptions: [{
    conditionId: 'paper-review-only',
    label: '모의 실행 검토에만 사용',
    description: '합성 fixture 안에서만 표시합니다.',
    markets: ['KR', 'US'],
  }],
}
```

각 목록의 ID는 고유해야 하며 `[A-Za-z0-9][A-Za-z0-9._-]{0,79}` 형식이어야 합니다. fixture와 정책 버전은 `sourceState: 'synthetic'`이어야 하고, 별칭은 `fictional: true`여야 합니다. 입력값은 화면에 표시하는 비어 있지 않은 문자열입니다. 화면은 mount 시 fixture를 복사하고 형식을 확인합니다. 실제 계좌명·계좌번호·잔고·인증 정보·운영 정책 정의는 이 계약에 넣지 않습니다.

`fixtures.mjs`의 기본 자료는 화면 표시와 테스트 전용으로 만든 허구 값입니다. S5의 읽기 전용 정책 목록이 나중에 제공되더라도 별도 검토한 adapter 없이 이 fixture로 취급하지 않습니다. S8는 S5 실행을 조회하거나 입력값을 추측하지 않습니다.

## 선택과 초안 동작

사용자는 다음 순서대로 모든 항목을 명시적으로 선택해야 합니다.

1. fixture 모의정책 버전을 선택합니다.
2. 허구 별칭을 선택합니다. 시장이 다른 별칭도 화면에 표시되지만 검증을 통과하지 못합니다.
3. 포함할 정책 입력을 하나 이상 선택합니다. 값은 읽기 전용이고, 포함 여부만 선택할 수 있습니다.
4. 선택한 정책 시장에서 허용되는 적용 조건을 하나 이상 고릅니다.
5. 차이와 검증 내용을 확인합니다. 유효하고 기존 초안과 다를 때만 `메모리 초안에 추가`를 누를 수 있습니다.

정책 버전을 바꾸면 별칭·입력·조건 선택을 초기화합니다. 별칭을 바꾸면 입력·조건 선택을 초기화하므로 종속 선택을 자동으로 이어가지 않습니다. 최신 초안과 같은 선택을 다시 추가해도 이력은 늘지 않습니다. 변경내역은 순번만 기록하며 실제 시각을 만들어 넣지 않습니다. 기록은 화면 인스턴스가 살아 있는 동안만 유지됩니다.

## 합성 fixture 검증 항목

`gui-next/tests/s8-live-policy.test.mjs`는 다음을 확인합니다.

- 버전·허구 별칭·입력·조건의 명시적 선택과 종속 선택 초기화
- 가상 별칭 강제, 시장 불일치 거부, 허용 조건 검증
- 읽기 전용 입력 문자열, 첫 초안과 수정 차이, 중복 초안 거부, destroy 시 메모리 이력 제거
- fixture 문자열 HTML escape 처리
- mount listener와 root 정리, stylesheet 선택자의 root 범위 제한
- 화면 코드에 브라우저 저장소·fetch·WebSocket·XHR 호출이 없는지 확인

테스트와 S10 staging은 `S8_SYNTHETIC_FIXTURE`만 사용합니다. S10은 이 모듈을 **실전투자 정책** 탭에 mount합니다. 초안은 현재 mount 인스턴스의 메모리에만 기록되므로 화면을 나가면 사라집니다. 브라우저 시각 검토와 실제 정책 record는 확인하지 않았으며, 이 통합은 실제 정책 연결을 제공하지 않습니다.
