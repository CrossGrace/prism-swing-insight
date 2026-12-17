export const LIVE_POLICY_STYLESHEET = new URL('./styles.css', import.meta.url).href;

const MARKETS = new Set(['KR', 'US']);
const SAFE_ID = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/;
const mountedRoots = new WeakMap();

function isRecord(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function copy(value) {
  return JSON.parse(JSON.stringify(value));
}

function deepFreeze(value) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
  for (const child of Object.values(value)) deepFreeze(child);
  return Object.freeze(value);
}

function assertId(value, label) {
  if (typeof value !== 'string' || !SAFE_ID.test(value)) {
    throw new TypeError(`${label} must be a short stable identifier.`);
  }
}

function assertLabel(value, label) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new TypeError(`${label} must be a non-empty string.`);
  }
}

function normalizeFixture(fixture) {
  if (!isRecord(fixture) || fixture.sourceState !== 'synthetic') {
    throw new TypeError('S8 accepts an explicitly synthetic fixture only.');
  }
  assertId(fixture.fixtureId, 'fixtureId');
  if (!Array.isArray(fixture.policyVersions) || fixture.policyVersions.length === 0
      || !Array.isArray(fixture.fictionalAliases) || fixture.fictionalAliases.length === 0
      || !Array.isArray(fixture.conditionOptions) || fixture.conditionOptions.length === 0) {
    throw new TypeError('S8 fixture requires policyVersions, fictionalAliases and conditionOptions.');
  }

  const policyIds = new Set();
  const policyVersions = fixture.policyVersions.map(policy => {
    if (!isRecord(policy) || policy.sourceState !== 'synthetic' || !MARKETS.has(policy.market)) {
      throw new TypeError('Each policy version must be a synthetic KR or US record.');
    }
    assertId(policy.policyVersion, 'policyVersion');
    assertLabel(policy.label, 'policy label');
    if (policyIds.has(policy.policyVersion)) throw new TypeError('Policy versions must be unique.');
    policyIds.add(policy.policyVersion);
    if (!Array.isArray(policy.inputs) || policy.inputs.length === 0) {
      throw new TypeError('Each policy version requires at least one explicit input.');
    }
    const inputIds = new Set();
    const inputs = policy.inputs.map(input => {
      if (!isRecord(input)) throw new TypeError('Policy inputs must be records.');
      assertId(input.inputId, 'inputId');
      assertLabel(input.label, 'input label');
      assertLabel(input.value, 'synthetic input value');
      if (inputIds.has(input.inputId)) throw new TypeError('Input IDs must be unique within a policy version.');
      inputIds.add(input.inputId);
      return {inputId: input.inputId, label: input.label, value: input.value};
    });
    return {
      policyVersion: policy.policyVersion,
      label: policy.label,
      market: policy.market,
      sourceState: 'synthetic',
      inputs,
    };
  });

  const aliasIds = new Set();
  const fictionalAliases = fixture.fictionalAliases.map(alias => {
    if (!isRecord(alias) || alias.fictional !== true || !MARKETS.has(alias.market)) {
      throw new TypeError('Every alias must be explicitly fictional and assigned to KR or US.');
    }
    assertId(alias.aliasId, 'aliasId');
    assertLabel(alias.label, 'fictional alias label');
    if (aliasIds.has(alias.aliasId)) throw new TypeError('Fictional aliases must be unique.');
    aliasIds.add(alias.aliasId);
    return {aliasId: alias.aliasId, label: alias.label, market: alias.market, fictional: true};
  });

  const conditionIds = new Set();
  const conditionOptions = fixture.conditionOptions.map(condition => {
    if (!isRecord(condition) || !Array.isArray(condition.markets) || condition.markets.length === 0
        || condition.markets.some(market => !MARKETS.has(market))) {
      throw new TypeError('Each condition must declare supported markets.');
    }
    assertId(condition.conditionId, 'conditionId');
    assertLabel(condition.label, 'condition label');
    assertLabel(condition.description, 'condition description');
    if (conditionIds.has(condition.conditionId)) throw new TypeError('Condition IDs must be unique.');
    conditionIds.add(condition.conditionId);
    return {
      conditionId: condition.conditionId,
      label: condition.label,
      description: condition.description,
      markets: [...new Set(condition.markets)],
    };
  });

  return {
    fixtureId: fixture.fixtureId,
    sourceState: 'synthetic',
    policyVersions,
    fictionalAliases,
    conditionOptions,
  };
}

function sortValues(values) {
  return [...values].sort((left, right) => String(left).localeCompare(String(right)));
}

function sameDraft(left, right) {
  if (!left || !right) return false;
  return left.policyVersion === right.policyVersion
    && left.market === right.market
    && JSON.stringify(sortValues(left.inputs.map(input => `${input.inputId}\u0000${input.value}`)))
      === JSON.stringify(sortValues(right.inputs.map(input => `${input.inputId}\u0000${input.value}`)))
    && JSON.stringify(sortValues(left.conditionIds)) === JSON.stringify(sortValues(right.conditionIds));
}

function draftDiff(before, after) {
  const changes = [];
  const add = (field, previous, next) => {
    if (previous !== next) changes.push({field, before: previous, after: next});
  };
  add('정책 버전', before?.policyVersion ?? '초안 없음', after.policyVersion);
  add('시장', before?.market ?? '초안 없음', after.market);

  const oldInputs = new Map((before?.inputs ?? []).map(input => [input.inputId, input]));
  const newInputs = new Map(after.inputs.map(input => [input.inputId, input]));
  const allInputIds = new Set([...oldInputs.keys(), ...newInputs.keys()]);
  for (const inputId of sortValues(allInputIds)) {
    const oldInput = oldInputs.get(inputId);
    const newInput = newInputs.get(inputId);
    const label = newInput?.label ?? oldInput?.label ?? inputId;
    add(`입력 · ${label}`, oldInput?.value ?? '포함 안 됨', newInput?.value ?? '포함 안 됨');
  }

  const oldConditions = before?.conditionLabels ?? [];
  const nextConditions = after.conditionLabels;
  add('적용 조건', oldConditions.length ? oldConditions.join(' · ') : '초안 없음',
    nextConditions.join(' · '));
  return changes;
}

function snapshot(state) {
  return copy({
    policyVersion: state.policyVersion,
    aliasId: state.aliasId,
    inputIds: state.inputIds,
    conditionIds: state.conditionIds,
    history: state.history,
    nextChangeNumber: state.nextChangeNumber,
  });
}

/**
 * Build the S8-local fixture model. The policy input interface here is an
 * explicit synthetic stand-in; it does not claim to be the missing S5 record.
 */
export function createLivePolicyDraftModel(fixture) {
  const input = normalizeFixture(fixture);
  const policyByVersion = new Map(input.policyVersions.map(policy => [policy.policyVersion, policy]));
  const aliasById = new Map(input.fictionalAliases.map(alias => [alias.aliasId, alias]));
  const conditionById = new Map(input.conditionOptions.map(condition => [condition.conditionId, condition]));
  const state = {policyVersion: null, aliasId: null, inputIds: [], conditionIds: [], history: [], nextChangeNumber: 1};

  function currentDraft(aliasId = state.aliasId) {
    return [...state.history].reverse().find(change => change.draft.aliasId === aliasId)?.draft ?? null;
  }

  function validation() {
    const issues = [];
    const policy = policyByVersion.get(state.policyVersion) ?? null;
    const alias = aliasById.get(state.aliasId) ?? null;
    if (!policy) issues.push({code: 'POLICY_VERSION_REQUIRED', message: '모의 정책 버전을 명시적으로 선택하십시오.'});
    if (!alias || alias.fictional !== true) {
      issues.push({code: 'FICTIONAL_ALIAS_REQUIRED', message: '허구 표시가 된 별칭을 명시적으로 선택하십시오.'});
    }
    if (policy && alias && policy.market !== alias.market) {
      issues.push({code: 'MARKET_MISMATCH', message: '정책과 별칭의 시장이 다릅니다.'});
    }

    const availableInputIds = new Set(policy?.inputs.map(item => item.inputId) ?? []);
    const selectedInputs = state.inputIds.filter(id => availableInputIds.has(id));
    if (selectedInputs.length === 0) {
      issues.push({code: 'POLICY_INPUT_REQUIRED', message: '포함할 정책 입력을 하나 이상 선택하십시오.'});
    }
    if (selectedInputs.length !== state.inputIds.length) {
      issues.push({code: 'POLICY_INPUT_INVALID', message: '선택한 입력이 현재 정책 버전에 없습니다.'});
    }

    if (state.conditionIds.length === 0) {
      issues.push({code: 'CONDITION_REQUIRED', message: '적용 조건을 하나 이상 선택하십시오.'});
    }
    const invalidCondition = state.conditionIds
      .map(id => conditionById.get(id))
      .some(condition => !condition || (policy && !condition.markets.includes(policy.market)));
    if (invalidCondition) {
      issues.push({code: 'CONDITION_INVALID', message: '적용 조건이 선택한 시장에서 유효하지 않습니다.'});
    }
    return {valid: issues.length === 0, issues};
  }

  function makeCandidate() {
    const check = validation();
    if (!check.valid) return null;
    const policy = policyByVersion.get(state.policyVersion);
    const alias = aliasById.get(state.aliasId);
    const selectedInputs = new Set(state.inputIds);
    const selectedConditions = new Set(state.conditionIds);
    return {
      policyVersion: policy.policyVersion,
      policyLabel: policy.label,
      market: policy.market,
      aliasId: alias.aliasId,
      aliasLabel: alias.label,
      inputs: policy.inputs.filter(item => selectedInputs.has(item.inputId)).map(item => ({...item})),
      conditionIds: input.conditionOptions
        .filter(item => selectedConditions.has(item.conditionId)).map(item => item.conditionId),
      conditionLabels: input.conditionOptions
        .filter(item => selectedConditions.has(item.conditionId)).map(item => item.label),
      sourceState: 'synthetic',
      activationState: 'draft-only',
    };
  }

  return {
    fixture: deepFreeze(copy(input)),
    getState() { return snapshot(state); },
    selectPolicyVersion(policyVersion) {
      if (policyVersion === '') {
        state.policyVersion = null;
        state.aliasId = null;
        state.inputIds = [];
        state.conditionIds = [];
        return true;
      }
      if (!policyByVersion.has(policyVersion)) return false;
      if (state.policyVersion === policyVersion) return true;
      state.policyVersion = policyVersion;
      state.aliasId = null;
      state.inputIds = [];
      state.conditionIds = [];
      return true;
    },
    selectAlias(aliasId) {
      if (aliasId === '') {
        state.aliasId = null;
        state.inputIds = [];
        state.conditionIds = [];
        return true;
      }
      if (!state.policyVersion || !aliasById.has(aliasId)) return false;
      if (state.aliasId === aliasId) return true;
      state.aliasId = aliasId;
      state.inputIds = [];
      state.conditionIds = [];
      return true;
    },
    toggleInput(inputId, checked) {
      const policy = policyByVersion.get(state.policyVersion);
      if (!state.aliasId || !policy?.inputs.some(item => item.inputId === inputId)) return false;
      const selected = new Set(state.inputIds);
      if (checked) selected.add(inputId);
      else selected.delete(inputId);
      state.inputIds = policy.inputs.filter(item => selected.has(item.inputId)).map(item => item.inputId);
      if (state.inputIds.length === 0) state.conditionIds = [];
      return true;
    },
    toggleCondition(conditionId, checked) {
      if (!state.aliasId || state.inputIds.length === 0 || !conditionById.has(conditionId)) return false;
      const selected = new Set(state.conditionIds);
      if (checked) selected.add(conditionId);
      else selected.delete(conditionId);
      state.conditionIds = input.conditionOptions.filter(item => selected.has(item.conditionId))
        .map(item => item.conditionId);
      return true;
    },
    validate: validation,
    preview() {
      const check = validation();
      const draft = check.valid ? makeCandidate() : null;
      const previous = draft ? currentDraft(draft.aliasId) : null;
      const changes = draft ? draftDiff(previous, draft) : [];
      return {
        valid: check.valid,
        issues: copy(check.issues),
        draft: draft ? copy(draft) : null,
        previous: previous ? copy(previous) : null,
        changes: copy(changes),
        unchanged: Boolean(draft && previous && sameDraft(previous, draft)),
      };
    },
    addDraft() {
      const preview = this.preview();
      if (!preview.valid || preview.unchanged || !preview.draft) return false;
      const changeNumber = state.nextChangeNumber++;
      const change = {
        changeNumber,
        kind: preview.previous ? 'revision' : 'new-draft',
        aliasId: preview.draft.aliasId,
        aliasLabel: preview.draft.aliasLabel,
        policyVersion: preview.draft.policyVersion,
        changes: preview.changes,
        draft: preview.draft,
      };
      state.history.push(change);
      return true;
    },
    resetSelection() {
      state.policyVersion = null;
      state.aliasId = null;
      state.inputIds = [];
      state.conditionIds = [];
    },
    clear() {
      this.resetSelection();
      state.history = [];
      state.nextChangeNumber = 1;
    },
  };
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, character => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[character]);
}

function checked(value) { return value ? ' checked' : ''; }

function issueMarkup(issue) {
  return `<li data-code="${escapeHtml(issue.code)}">${escapeHtml(issue.message)}</li>`;
}

function selectionMarkup(model) {
  const state = model.getState();
  const fixture = model.fixture;
  const policy = fixture.policyVersions.find(item => item.policyVersion === state.policyVersion) ?? null;
  const aliasesEnabled = Boolean(policy);
  const inputsEnabled = Boolean(policy && state.aliasId);
  const conditionsEnabled = inputsEnabled && state.inputIds.length > 0;
  const inputIds = new Set(state.inputIds);
  const conditionIds = new Set(state.conditionIds);
  const aliases = fixture.fictionalAliases;
  const visibleInputs = policy?.inputs ?? [];
  const check = model.validate();

  return `
    <section class="s8-panel s8-selection-panel" aria-labelledby="s8-selection-title">
      <div class="s8-panel-heading"><div><p class="s8-eyebrow">EXPLICIT SELECTION CHAIN</p><h3 id="s8-selection-title">초안 대상과 입력 선택</h3></div>
        <span class="s8-badge" data-state="synthetic">합성 자료 · synthetic</span></div>
      <ol class="s8-step-list">
        <li><span>01</span><strong>모의 정책 버전</strong></li><li aria-hidden="true">→</li>
        <li><span>02</span><strong>가상 별칭</strong></li><li aria-hidden="true">→</li>
        <li><span>03</span><strong>정책 입력</strong></li><li aria-hidden="true">→</li>
        <li><span>04</span><strong>적용 조건</strong></li>
      </ol>
      <button class="s8-reset-button" type="button" data-s8-action="reset-selection">선택 초기화</button>
      <div class="s8-selection-grid">
        <label class="s8-field">1. 모의 정책 버전
          <select data-s8-role="policy-version" data-s8-focus-key="policy-version" aria-label="모의 정책 버전">
            <option value="">버전을 선택하십시오</option>
            ${fixture.policyVersions.map(item => `<option value="${escapeHtml(item.policyVersion)}"${item.policyVersion === state.policyVersion ? ' selected' : ''}>${escapeHtml(item.label)} · ${escapeHtml(item.policyVersion)}</option>`).join('')}
          </select>
          <small>버전 ID는 S5 run의 policyVersion 이름과 같은 필드 이름을 씁니다.</small>
        </label>
        <label class="s8-field">2. 가상 별칭
          <select data-s8-role="alias" data-s8-focus-key="alias" aria-label="가상 모의 별칭"${aliasesEnabled ? '' : ' disabled'}>
            <option value="">${aliasesEnabled ? '허구 별칭을 선택하십시오' : '먼저 정책 버전을 선택하십시오'}</option>
            ${aliases.map(alias => `<option value="${escapeHtml(alias.aliasId)}"${alias.aliasId === state.aliasId ? ' selected' : ''}>${escapeHtml(alias.label)} · ${escapeHtml(alias.market)}</option>`).join('')}
          </select>
          <small>모든 선택지는 fictional: true인 로컬 fixture 별칭입니다.</small>
        </label>
        <fieldset class="s8-choice-group"${inputsEnabled ? '' : ' disabled'}>
          <legend>3. 포함할 정책 입력</legend>
          ${visibleInputs.length ? visibleInputs.map(item => `<label class="s8-choice" data-s8-input-choice>
            <input type="checkbox" data-s8-role="input" data-s8-focus-key="input-${escapeHtml(item.inputId)}" data-input-id="${escapeHtml(item.inputId)}"${checked(inputIds.has(item.inputId))}${inputsEnabled ? '' : ' disabled'}>
            <span><strong>${escapeHtml(item.label)}</strong><code>${escapeHtml(item.value)}</code></span>
          </label>`).join('') : '<p class="s8-empty-copy">정책 버전을 먼저 선택하면 합성 입력이 표시됩니다.</p>'}
          <small>입력값은 읽기 전용이며, 포함 여부만 직접 고를 수 있습니다.</small>
        </fieldset>
        <fieldset class="s8-choice-group"${conditionsEnabled ? '' : ' disabled'}>
          <legend>4. 적용 조건</legend>
          ${fixture.conditionOptions.map(item => `<label class="s8-choice s8-condition-choice">
            <input type="checkbox" data-s8-role="condition" data-s8-focus-key="condition-${escapeHtml(item.conditionId)}" data-condition-id="${escapeHtml(item.conditionId)}"${checked(conditionIds.has(item.conditionId))}${conditionsEnabled ? '' : ' disabled'}>
            <span><strong>${escapeHtml(item.label)}</strong><small>${escapeHtml(item.description)}</small></span>
          </label>`).join('')}
          <small>${conditionsEnabled ? '하나 이상 선택해야 초안을 검증할 수 있습니다.' : '정책 입력을 하나 이상 고른 뒤 선택할 수 있습니다.'}</small>
        </fieldset>
      </div>
      <p class="s8-market-note" data-state="${check.issues.some(item => item.code === 'MARKET_MISMATCH') ? 'invalid' : 'neutral'}">정책과 별칭의 시장 일치 여부는 검증 단계에서 확인합니다.</p>
    </section>`;
}

function validationMarkup(preview) {
  const issues = preview.issues;
  return `<section class="s8-panel" aria-labelledby="s8-validation-title">
    <div class="s8-panel-heading"><div><p class="s8-eyebrow">LOCAL VALIDATION</p><h3 id="s8-validation-title">초안 검증</h3></div>
      <span class="s8-badge" data-state="${preview.valid ? 'valid' : 'pending'}">${preview.valid ? '검증 통과 · fixture 조건' : '선택 필요'}</span></div>
    ${issues.length ? `<ul class="s8-validation-list" aria-live="polite">${issues.map(issueMarkup).join('')}</ul>`
      : '<p class="s8-success-copy">버전, 허구 별칭, 입력, 조건을 모두 확인했습니다. 실제 적용이나 주문은 수행되지 않습니다.</p>'}
  </section>`;
}

function previewMarkup(preview) {
  let body;
  if (!preview.valid) {
    body = '<p class="s8-empty-copy">선택 연쇄를 완료하면 허구 별칭 기준의 변경 차이를 표시합니다.</p>';
  } else if (preview.unchanged) {
    body = '<p class="s8-empty-copy">현재 메모리 초안과 차이가 없습니다. 새 변경 이력은 추가되지 않습니다.</p>';
  } else {
    body = `<div class="s8-diff-table" role="table" aria-label="현재 메모리 초안과 선택안의 차이">
      <div class="s8-diff-row s8-diff-head" role="row"><span role="columnheader">항목</span><span role="columnheader">이전 초안</span><span role="columnheader">선택안</span></div>
      ${preview.changes.map(change => `<div class="s8-diff-row" role="row"><strong role="cell">${escapeHtml(change.field)}</strong>
        <span role="cell">${escapeHtml(change.before)}</span><span role="cell">${escapeHtml(change.after)}</span></div>`).join('')}
    </div>`;
  }
  const canAdd = preview.valid && !preview.unchanged;
  return `<section class="s8-panel" aria-labelledby="s8-preview-title">
    <div class="s8-panel-heading"><div><p class="s8-eyebrow">PREVIEW ONLY</p><h3 id="s8-preview-title">초안 변경 미리보기</h3></div>
      <span class="s8-badge" data-state="draft-only">초안 전용</span></div>
    ${preview.draft ? `<p class="s8-preview-target">대상 · ${escapeHtml(preview.draft.aliasLabel)} / ${escapeHtml(preview.draft.policyLabel)}</p>` : ''}
    ${body}
    <button class="s8-primary-button" type="button" data-s8-action="add-draft" data-s8-focus-key="add-draft"${canAdd ? '' : ' disabled'}>메모리 초안에 추가</button>
    <p class="s8-warning-copy">이 동작은 이 화면 인스턴스의 메모리 기록만 바꿉니다. 실전 활성화, 정책 적용, 서버 저장은 없습니다.</p>
  </section>`;
}

function historyMarkup(state) {
  const rows = [...state.history].reverse();
  return `<section class="s8-panel" aria-labelledby="s8-history-title">
    <div class="s8-panel-heading"><div><p class="s8-eyebrow">INSTANCE MEMORY ONLY</p><h3 id="s8-history-title">이 화면의 초안 변경내역</h3></div>
      <span class="s8-badge" data-state="neutral">${rows.length}건</span></div>
    ${rows.length ? `<ol class="s8-history-list" aria-live="polite">${rows.map(change => `<li>
      <div class="s8-history-heading"><strong>변경 #${change.changeNumber} · ${change.kind === 'revision' ? '초안 변경' : '신규 초안'}</strong>
        <span>${escapeHtml(change.aliasLabel)} · ${escapeHtml(change.policyVersion)}</span></div>
      <ul>${change.changes.map(item => `<li><strong>${escapeHtml(item.field)}</strong><span>${escapeHtml(item.before)} → ${escapeHtml(item.after)}</span></li>`).join('')}</ul>
    </li>`).join('')}</ol>` : '<p class="s8-empty-copy">아직 이 화면에서 만든 초안 변경이 없습니다.</p>'}
  </section>`;
}

function screenMarkup(model) {
  const state = model.getState();
  const preview = model.preview();
  return `<section class="s8-screen" data-s8-live-policy aria-labelledby="s8-title">
    <header class="s8-header"><div><p class="s8-eyebrow">S8 · LIVE POLICY DRAFT</p><h2 id="s8-title">실전투자 정책 초안</h2>
      <p>허구 별칭에 합성 모의정책을 연결해 입력과 적용 조건을 검토합니다.</p></div>
      <div class="s8-state-stack"><span class="s8-badge" data-state="synthetic">합성 fixture</span><span class="s8-badge" data-state="draft-only">활성화 안 됨</span></div></header>
    <aside class="s8-safety-note" role="note"><strong>읽기 전용 화면</strong><span>실제 계좌·잔고·정책을 읽거나 바꾸지 않습니다. 네트워크 요청은 없고, 브라우저 저장소나 서버에 쓰지 않습니다. 입력값은 예시 문자열입니다.</span></aside>
    <div class="s8-layout"><div class="s8-main">
      ${selectionMarkup(model)}
      ${validationMarkup(preview)}
      ${previewMarkup(preview)}
    </div><aside class="s8-history-column">${historyMarkup(state)}
      <section class="s8-panel s8-limits-panel" aria-labelledby="s8-limits-title"><p class="s8-eyebrow">BOUNDARY</p><h3 id="s8-limits-title">이 화면에서 할 수 없는 작업</h3>
        <ul><li>실전 정책 활성화·적용</li><li>주문 제출 또는 계좌 조회</li><li>브라우저·서버 저장</li><li>fixture 밖 데이터 연결</li></ul>
      </section>
    </aside></div>
  </section>`;
}

/** Mount S8 into a dedicated host-owned element with synthetic fixture input. */
export function mountLivePolicy({root, fixture} = {}) {
  if (!root || typeof root.addEventListener !== 'function' || typeof root.removeEventListener !== 'function') {
    throw new TypeError('mountLivePolicy requires a dedicated DOM root.');
  }
  if (mountedRoots.has(root)) throw new TypeError('This root already has a mounted S8 screen.');
  const model = createLivePolicyDraftModel(fixture);
  let destroyed = false;
  mountedRoots.set(root, true);

  function render({restoreFocus = null} = {}) {
    if (destroyed) return;
    root.innerHTML = screenMarkup(model);
    if (restoreFocus) {
      const focusable = root.querySelector?.(`[data-s8-focus-key="${restoreFocus}"]`);
      focusable?.focus?.({preventScroll: true});
    }
  }

  function onChange(event) {
    const target = event.target?.closest?.('[data-s8-role]');
    if (!target) return;
    const role = target.dataset?.s8Role;
    let restoreFocus = null;
    if (role === 'policy-version') {
      model.selectPolicyVersion(target.value);
      restoreFocus = 'policy-version';
    } else if (role === 'alias') {
      model.selectAlias(target.value);
      restoreFocus = 'alias';
    } else if (role === 'input') {
      model.toggleInput(target.dataset.inputId, Boolean(target.checked));
      restoreFocus = target.dataset.s8FocusKey;
    } else if (role === 'condition') {
      model.toggleCondition(target.dataset.conditionId, Boolean(target.checked));
      restoreFocus = target.dataset.s8FocusKey;
    } else return;
    render({restoreFocus});
  }

  function onClick(event) {
    const target = event.target?.closest?.('[data-s8-action]');
    if (!target) return;
    const action = target.dataset?.s8Action;
    if (action === 'add-draft') model.addDraft();
    else if (action === 'reset-selection') model.resetSelection();
    else return;
    render({restoreFocus: 'policy-version'});
  }

  root.addEventListener('change', onChange);
  root.addEventListener('click', onClick);
  render();

  return {
    getState() { return model.getState(); },
    getPreview() { return model.preview(); },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      root.removeEventListener('change', onChange);
      root.removeEventListener('click', onClick);
      model.clear();
      root.innerHTML = '';
      mountedRoots.delete(root);
    },
  };
}
