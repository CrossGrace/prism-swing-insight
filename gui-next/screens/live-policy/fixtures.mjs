function deepFreeze(value) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
  for (const child of Object.values(value)) deepFreeze(child);
  return Object.freeze(value);
}

// These records are deliberately fictional. They are not S5 policy definitions
// or account records; they exercise the S8-only fixture interface documented in
// README.md until a canonical read-only policy source exists.
export const S8_SYNTHETIC_FIXTURE = deepFreeze({
  fixtureId: 's8-synthetic-policy-fixture-v1',
  sourceState: 'synthetic',
  policyVersions: [
    {
      policyVersion: 'paper-synthetic-kr-v1',
      label: '합성 추세 모형 KR A · v1',
      market: 'KR',
      sourceState: 'synthetic',
      inputs: [
        {inputId: 'entry-profile-a', label: '진입 프로필', value: 'SYNTH-KR-ENTRY-A'},
        {inputId: 'sizing-profile-a', label: '비중 프로필', value: 'SYNTH-KR-SIZE-A'},
        {inputId: 'exit-profile-a', label: '청산 프로필', value: 'SYNTH-KR-EXIT-A'},
      ],
    },
    {
      policyVersion: 'paper-synthetic-kr-v2',
      label: '합성 추세 모형 KR B · v2',
      market: 'KR',
      sourceState: 'synthetic',
      inputs: [
        {inputId: 'entry-profile-b', label: '진입 프로필', value: 'SYNTH-KR-ENTRY-B'},
        {inputId: 'sizing-profile-b', label: '비중 프로필', value: 'SYNTH-KR-SIZE-B'},
        {inputId: 'exit-profile-b', label: '청산 프로필', value: 'SYNTH-KR-EXIT-B'},
      ],
    },
    {
      policyVersion: 'paper-synthetic-us-v1',
      label: '합성 추세 모형 US A · v1',
      market: 'US',
      sourceState: 'synthetic',
      inputs: [
        {inputId: 'entry-profile-us-a', label: '진입 프로필', value: 'SYNTH-US-ENTRY-A'},
        {inputId: 'sizing-profile-us-a', label: '비중 프로필', value: 'SYNTH-US-SIZE-A'},
        {inputId: 'exit-profile-us-a', label: '청산 프로필', value: 'SYNTH-US-EXIT-A'},
      ],
    },
  ],
  fictionalAliases: [
    {aliasId: 'fictional-kr-alpha', label: '가상 모의 별칭 · KR Alpha', market: 'KR', fictional: true},
    {aliasId: 'fictional-kr-beta', label: '가상 모의 별칭 · KR Beta', market: 'KR', fictional: true},
    {aliasId: 'fictional-us-alpha', label: '가상 모의 별칭 · US Alpha', market: 'US', fictional: true},
  ],
  conditionOptions: [
    {
      conditionId: 'paper-review-only',
      label: '모의 실행 검토에만 사용',
      description: '허구 화면 안에서 다음 모의 실행 검토 대상으로만 표시합니다.',
      markets: ['KR', 'US'],
    },
    {
      conditionId: 'same-market-only',
      label: '선택한 정책과 같은 시장만',
      description: '정책과 별칭의 시장이 일치해야 유효합니다.',
      markets: ['KR', 'US'],
    },
    {
      conditionId: 'synthetic-scenario-only',
      label: '합성 시나리오 자료만',
      description: '현실 종목이나 계좌가 아닌 fixture 자료만 가리킵니다.',
      markets: ['KR', 'US'],
    },
  ],
});
