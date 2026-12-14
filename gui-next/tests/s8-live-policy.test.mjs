import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {test} from 'node:test';
import {S8_SYNTHETIC_FIXTURE} from '../screens/live-policy/fixtures.mjs';
import {
  createLivePolicyDraftModel,
  LIVE_POLICY_STYLESHEET,
  mountLivePolicy,
} from '../screens/live-policy/index.mjs';

function readyModel() {
  const model = createLivePolicyDraftModel(S8_SYNTHETIC_FIXTURE);
  assert.equal(model.selectPolicyVersion('paper-synthetic-kr-v1'), true);
  assert.equal(model.selectAlias('fictional-kr-alpha'), true);
  assert.equal(model.toggleInput('entry-profile-a', true), true);
  assert.equal(model.toggleCondition('paper-review-only', true), true);
  return model;
}

function eventTarget(selector, dataset, extra = {}) {
  const target = {dataset, ...extra};
  target.closest = candidate => candidate === selector ? target : null;
  return target;
}

class FakeRoot {
  constructor() {
    this.listeners = new Map();
    this.markup = '';
    this.focusedKey = null;
  }

  set innerHTML(value) { this.markup = value; }
  get innerHTML() { return this.markup; }

  addEventListener(type, listener) {
    const listeners = this.listeners.get(type) ?? new Set();
    listeners.add(listener);
    this.listeners.set(type, listeners);
  }

  removeEventListener(type, listener) { this.listeners.get(type)?.delete(listener); }

  querySelector(selector) {
    const match = /^\[data-s8-focus-key="([A-Za-z0-9._-]+)"\]$/.exec(selector);
    if (!match) return null;
    const focusKey = match[1];
    return {focus: () => { this.focusedKey = focusKey; }};
  }

  dispatch(type, target) {
    for (const listener of this.listeners.get(type) ?? []) listener({target});
  }
}

test('S8 requires explicit version, fictional alias, inputs and conditions in order', () => {
  const model = createLivePolicyDraftModel(S8_SYNTHETIC_FIXTURE);
  const initial = model.validate();
  assert.equal(initial.valid, false);
  assert.deepEqual(initial.issues.map(issue => issue.code), [
    'POLICY_VERSION_REQUIRED', 'FICTIONAL_ALIAS_REQUIRED', 'POLICY_INPUT_REQUIRED', 'CONDITION_REQUIRED',
  ]);
  assert.equal(model.selectAlias('fictional-kr-alpha'), false);
  assert.equal(model.toggleInput('entry-profile-a', true), false);
  assert.equal(model.toggleCondition('paper-review-only', true), false);

  assert.equal(model.selectPolicyVersion('paper-synthetic-kr-v1'), true);
  assert.equal(model.getState().aliasId, null);
  assert.equal(model.selectAlias('fictional-kr-alpha'), true);
  assert.equal(model.toggleInput('entry-profile-a', true), true);
  assert.equal(model.getState().conditionIds.length, 0);
  assert.equal(model.toggleCondition('paper-review-only', true), true);
  const preview = model.preview();
  assert.equal(preview.valid, true);
  assert.equal(preview.draft.sourceState, 'synthetic');
  assert.equal(preview.draft.activationState, 'draft-only');
  assert.deepEqual(preview.draft.inputs.map(input => input.value), ['SYNTH-KR-ENTRY-A']);

  const detachedState = model.getState();
  detachedState.inputIds.push('tampered');
  assert.deepEqual(model.getState().inputIds, ['entry-profile-a']);
});

test('market mismatch fails validation and a version change clears dependent choices', () => {
  const model = createLivePolicyDraftModel(S8_SYNTHETIC_FIXTURE);
  model.selectPolicyVersion('paper-synthetic-kr-v1');
  model.selectAlias('fictional-us-alpha');
  model.toggleInput('entry-profile-a', true);
  model.toggleCondition('paper-review-only', true);
  assert.equal(model.validate().issues.some(issue => issue.code === 'MARKET_MISMATCH'), true);

  assert.equal(model.selectPolicyVersion('paper-synthetic-us-v1'), true);
  assert.deepEqual(model.getState(), {
    policyVersion: 'paper-synthetic-us-v1', aliasId: null, inputIds: [], conditionIds: [], history: [], nextChangeNumber: 1,
  });
  assert.equal(model.selectAlias('fictional-us-alpha'), true);
  model.toggleInput('entry-profile-us-a', true);
  model.toggleCondition('paper-review-only', true);
  assert.equal(model.validate().valid, true);
});

test('draft diff and change history are local, revision-aware and reject unchanged drafts', () => {
  const model = readyModel();
  const firstPreview = model.preview();
  assert.equal(firstPreview.valid, true);
  assert.equal(firstPreview.previous, null);
  assert.equal(firstPreview.changes.some(change => change.field === '입력 · 진입 프로필'), true);
  assert.equal(model.addDraft(), true);
  assert.equal(model.getState().history.length, 1);
  assert.equal(model.getState().history[0].kind, 'new-draft');
  assert.equal(model.preview().unchanged, true);
  assert.equal(model.addDraft(), false);

  model.selectPolicyVersion('paper-synthetic-kr-v2');
  assert.equal(model.getState().aliasId, null);
  model.selectAlias('fictional-kr-alpha');
  model.toggleInput('entry-profile-b', true);
  model.toggleCondition('paper-review-only', true);
  const revision = model.preview();
  assert.equal(revision.valid, true);
  assert.equal(revision.changes.some(change => change.field === '정책 버전'), true);
  assert.equal(revision.changes.some(change => change.field === '입력 · 진입 프로필'), true);
  assert.equal(model.addDraft(), true);
  assert.equal(model.getState().history.length, 2);
  assert.equal(model.getState().history[1].kind, 'revision');
  assert.equal(model.getState().history[1].changes.length, revision.changes.length);

  model.resetSelection();
  assert.equal(model.getState().policyVersion, null);
  assert.equal(model.getState().history.length, 2);
});

test('synthetic input contract rejects operational records and only accepts fictional aliases', () => {
  assert.throws(() => createLivePolicyDraftModel({...S8_SYNTHETIC_FIXTURE, sourceState: 'observed'}), /synthetic fixture only/);
  const withOperationalAlias = structuredClone(S8_SYNTHETIC_FIXTURE);
  withOperationalAlias.fictionalAliases[0].fictional = false;
  assert.throws(() => createLivePolicyDraftModel(withOperationalAlias), /explicitly fictional/);
  const duplicatedPolicy = structuredClone(S8_SYNTHETIC_FIXTURE);
  duplicatedPolicy.policyVersions.push(structuredClone(duplicatedPolicy.policyVersions[0]));
  assert.throws(() => createLivePolicyDraftModel(duplicatedPolicy), /Policy versions must be unique/);
});

test('mount renders the safety boundary, handles selections and removes listeners/root on destroy', () => {
  const root = new FakeRoot();
  const mounted = mountLivePolicy({root, fixture: S8_SYNTHETIC_FIXTURE});
  assert.throws(() => mountLivePolicy({root, fixture: S8_SYNTHETIC_FIXTURE}), /already has a mounted/);
  assert.match(root.innerHTML, /실제 계좌·잔고·정책을 읽거나 바꾸지 않습니다/);
  assert.match(root.innerHTML, /브라우저 저장소나 서버에 쓰지 않습니다/);
  assert.match(root.innerHTML, /data-s8-role="alias"[^>]* disabled/);

  root.dispatch('change', eventTarget('[data-s8-role]', {s8Role: 'policy-version'}, {value: 'paper-synthetic-kr-v1'}));
  assert.equal(root.focusedKey, 'policy-version');
  root.dispatch('change', eventTarget('[data-s8-role]', {s8Role: 'alias'}, {value: 'fictional-kr-alpha'}));
  root.dispatch('change', eventTarget('[data-s8-role]', {s8Role: 'input', inputId: 'entry-profile-a', s8FocusKey: 'input-entry-profile-a'}, {checked: true}));
  root.dispatch('change', eventTarget('[data-s8-role]', {s8Role: 'condition', conditionId: 'paper-review-only', s8FocusKey: 'condition-paper-review-only'}, {checked: true}));
  assert.equal(mounted.getPreview().valid, true);
  assert.equal(root.innerHTML.includes('SYNTH-KR-ENTRY-A'), true);
  assert.equal(root.innerHTML.includes('초안 변경 미리보기'), true);

  root.dispatch('click', eventTarget('[data-s8-action]', {s8Action: 'add-draft'}));
  assert.equal(mounted.getState().history.length, 1);
  assert.equal(root.focusedKey, 'policy-version');
  assert.match(root.innerHTML, /변경 #1 · 신규 초안/);
  root.dispatch('click', eventTarget('[data-s8-action]', {s8Action: 'reset-selection'}));
  assert.equal(mounted.getState().policyVersion, null);
  assert.equal(mounted.getState().history.length, 1);

  mounted.destroy();
  assert.equal(root.innerHTML, '');
  assert.equal(root.listeners.get('change').size, 0);
  assert.equal(root.listeners.get('click').size, 0);
  assert.equal(mounted.getState().history.length, 0);
  mounted.destroy();
  const remounted = mountLivePolicy({root, fixture: S8_SYNTHETIC_FIXTURE});
  remounted.destroy();
});

test('fixture labels and values are escaped before rendering', () => {
  const fixture = structuredClone(S8_SYNTHETIC_FIXTURE);
  fixture.policyVersions[0].label = '<img src=x onerror=alert(1)>';
  fixture.policyVersions[0].inputs[0].value = '<script>bad()</script>';
  const root = new FakeRoot();
  mountLivePolicy({root, fixture});
  assert.match(root.innerHTML, /&lt;img src=x onerror=alert\(1\)&gt;/);
  root.dispatch('change', eventTarget('[data-s8-role]', {s8Role: 'policy-version'}, {value: 'paper-synthetic-kr-v1'}));
  assert.match(root.innerHTML, /&lt;script&gt;bad\(\)&lt;\/script&gt;/);
  assert.doesNotMatch(root.innerHTML, /<script>bad\(\)<\/script>/);
});

test('screen has no network or browser persistence APIs and CSS stays under its root', async () => {
  const moduleSource = await readFile(new URL('../screens/live-policy/index.mjs', import.meta.url), 'utf8');
  const cssUrl = new URL('../screens/live-policy/styles.css', import.meta.url);
  const css = await readFile(cssUrl, 'utf8');
  assert.equal(LIVE_POLICY_STYLESHEET, cssUrl.href);
  assert.doesNotMatch(moduleSource, /\b(?:fetch|XMLHttpRequest|WebSocket|localStorage|sessionStorage|indexedDB)\b/);
  assert.doesNotMatch(css, /:root|\bbody\b/);
  const selectors = [...css.matchAll(/([^{}]+)\{/g)].map(match => match[1].trim()).filter(selector => !selector.startsWith('@'));
  assert.ok(selectors.length > 0);
  for (const selectorGroup of selectors) {
    for (const selector of selectorGroup.split(',')) {
      assert.ok(selector.trim().startsWith('[data-s8-live-policy]'), `Unscoped selector: ${selector.trim()}`);
    }
  }
});
