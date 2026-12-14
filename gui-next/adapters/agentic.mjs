import {
  validateAgentDecision,
  validateOrderPlan,
  usableEvidenceForDecision,
} from '../contracts/contract.mjs';
import {
  adapterResult,
  addValidation,
  exactDecimal,
  exactSourceId,
  issue,
  nullableInstant,
  provenance,
  validateAdapterPayload,
} from './common.mjs';

const differenceStatuses = new Set(['changed', 'unchanged', 'missing_before', 'missing_after', 'missing_both']);
const modes = new Set(['on', 'off']);
const recordStates = new Set(['present', 'missing', 'invalid', 'unverified']);

function sourceRecordRef(row) {
  const id = exactSourceId(row?.id) ?? exactSourceId(row?.sourceRecordId)
    ?? exactSourceId(row?.decisionId) ?? exactSourceId(row?.planId);
  if (id) return {ref: id, contentHash: null};
  const hash = typeof row?.response_hash === 'string' && /^[a-f0-9]{64}$/.test(row.response_hash)
    ? row.response_hash : null;
  return hash ? {ref: `response-sha256:${hash}`, contentHash: hash} : {ref: null, contentHash: null};
}

function explicitLink(row, links, sourceRecordId) {
  const direct = {
    sourceRecordId,
    decisionId: exactSourceId(row.decisionId),
    runId: exactSourceId(row.runId),
    planId: exactSourceId(row.planId),
    policyVersion: exactSourceId(row.policyVersion),
    symbol: exactSourceId(row.symbol),
    venue: exactSourceId(row.venue),
    basis: row.basis,
  };
  if (direct.decisionId && direct.runId) return direct;
  const matches = (Array.isArray(links) ? links : []).filter(link => link?.sourceRecordId === sourceRecordId && sourceRecordId !== null);
  return matches.length === 1 ? {...matches[0]} : null;
}

function mappedReason(row, sourceId, sourceRecordId, evidenceState, fieldName) {
  const raw = row?.opinion?.rationale;
  if (typeof raw !== 'string' || !raw.trim() || !sourceRecordId) return null;
  const evidenceRefs = Array.isArray(row?.opinion?.evidence_ids)
    ? row.opinion.evidence_ids.filter(value => typeof value === 'string') : [];
  return {
    code: null,
    text: raw,
    sourceField: fieldName,
    sourceRecordId,
    evidenceRefs,
    provenance: provenance(sourceId, {sourceRecordId, evidenceState}),
  };
}

function mappedDifferences(row, sourceId, path, issues) {
  if (!Array.isArray(row?.differences)) return [];
  return row.differences.map((difference, index) => {
    const currentPath = `${path}.differences[${index}]`;
    if (!difference || typeof difference !== 'object' || Array.isArray(difference)) {
      issues.push(issue('DECISION_DIFFERENCE_INVALID', currentPath, 'Recorded difference must be an object.'));
      return null;
    }
    if (!differenceStatuses.has(difference.status)) {
      issues.push(issue('DECISION_DIFFERENCE_STATUS_MISSING', currentPath,
        'Difference values are preserved in sourceOpinion but no before/after state is inferred.', 'warning'));
      return null;
    }
    const before = exactDecimal(difference.before, `${currentPath}.before`, issues);
    const after = exactDecimal(difference.after, `${currentPath}.after`, issues);
    return {
      field: typeof difference.field === 'string' ? difference.field : '',
      unit: typeof difference.unit === 'string' ? difference.unit : null,
      before,
      after,
      status: difference.status,
      evidenceRefs: Array.isArray(difference.evidenceRefs) ? difference.evidenceRefs.filter(item => typeof item === 'string') : [],
      sourceRecordIds: Array.isArray(difference.sourceRecordIds) ? difference.sourceRecordIds.filter(item => typeof item === 'string') : [],
      sourceId,
    };
  }).filter(Boolean);
}

function mappedEvidence(rows, parentEvidenceState) {
  if (!Array.isArray(rows)) return [];
  return rows.map(row => {
    const evidenceId = exactSourceId(row?.evidenceId) ?? exactSourceId(row?.id);
    if (!row || typeof row !== 'object' || Array.isArray(row) || !evidenceId) return null;
    const evidenceState = row.evidenceState
      ?? (row.reconstructed === true ? 'restored' : parentEvidenceState);
    return {
      evidenceId,
      kind: typeof row.kind === 'string' ? row.kind : 'unknown',
      title: typeof row.title === 'string' ? row.title : null,
      text: typeof row.text === 'string' ? row.text : null,
      url: typeof row.url === 'string' ? row.url : null,
      provenance: provenance('agent-decisions', {
        sourceRecordId: evidenceId,
        evidenceState,
        publishedAt: nullableInstant(row.publishedAt),
        capturedAt: nullableInstant(row.capturedAt),
        availableAt: nullableInstant(row.availableAt),
        asOf: nullableInstant(row.asOf),
        contentHash: row.contentHash,
      }),
      sourceRecord: structuredClone(row),
    };
  }).filter(Boolean);
}

function decisionRecord(row, link, sourceRef, evidenceState, index) {
  const issues = [];
  const decisionId = exactSourceId(link.decisionId) ?? exactSourceId(row.decisionId);
  const runId = exactSourceId(link.runId) ?? exactSourceId(row.runId);
  if (!decisionId || !runId) {
    return adapterResult(null, [issue('DECISION_LINK_UNVERIFIED', `$.rows[${index}]`,
      'Decision is not linked to a run by an explicit recorded source ID or hash.')]);
  }
  const sourceRecordId = sourceRef.ref;
  const asOf = nullableInstant(row.as_of ?? row.asOf);
  const sentAt = nullableInstant(row.sent_at ?? row.sentAt);
  const completedAt = nullableInstant(row.completed_at ?? row.completedAt);
  const sourceTimesPresent = asOf !== null && sentAt !== null && completedAt !== null;
  const rawMode = row.mode;
  const opinion = row.opinion && typeof row.opinion === 'object' ? row.opinion : {};
  const sourceEvidence = Array.isArray(row.evidence) ? row.evidence : null;
  const mappedEvidenceRecords = mappedEvidence(sourceEvidence, evidenceState);
  const evidenceRefs = Array.isArray(opinion.evidence_ids)
    ? opinion.evidence_ids.filter(value => typeof value === 'string')
    : mappedEvidenceRecords.map(item => item.evidenceId);
  const usableEvidence = usableEvidenceForDecision({asOf, evidenceRefs}, mappedEvidenceRecords);
  issues.push(...usableEvidence.issues.map(item => ({
    ...item,
    path: `$.rows[${index}]${item.path === '$' ? '' : item.path.slice(1)}`,
    severity: 'warning',
  })));
  const provenanceValue = provenance('agent-decisions', {
    sourceRecordId,
    evidenceState,
    asOf,
    contentHash: sourceRef.contentHash,
  });
  const decision = {
    decisionId,
    runId,
    policyHash: typeof row.policyHash === 'string' ? row.policyHash
      : typeof row.policy_hash === 'string' ? row.policy_hash : null,
    mode: modes.has(rawMode) ? rawMode : null,
    recordState: recordStates.has(row.recordState) ? row.recordState : (sourceTimesPresent ? 'present' : 'unverified'),
    action: typeof opinion.action === 'string' ? opinion.action : null,
    reason: mappedReason(row, 'agent-decisions', sourceRecordId, evidenceState, 'opinion.rationale'),
    differences: mappedDifferences(row, 'agent-decisions', `$.rows[${index}]`, issues),
    evidenceRefs,
    asOf,
    sentAt,
    completedAt,
    planIds: Array.isArray(row.planIds) ? row.planIds.filter(value => typeof value === 'string') : [],
    fillIds: Array.isArray(row.fillIds) ? row.fillIds.filter(value => typeof value === 'string') : [],
    provenance: provenanceValue,
    identityState: sourceRef.ref ? 'source' : 'derived-display-only',
    sourceMode: rawMode ?? null,
    sourceVersion: row.version ?? null,
    sourceRequestHash: row.request_hash ?? null,
    sourceResponseHash: row.response_hash ?? null,
    sourceOpinion: row.opinion ? structuredClone(row.opinion) : null,
    sourceEvidence: sourceEvidence ? structuredClone(sourceEvidence) : null,
    usableEvidence: usableEvidence.items.map(item => item.evidenceId),
    evidenceTimingIssues: usableEvidence.issues,
    differencesState: Array.isArray(row.differences) ? 'recorded' : 'missing',
  };
  const check = validateAgentDecision(decision);
  addValidation(issues, check, `$.rows[${index}]`);
  return adapterResult(decision, issues);
}

export function normalizeAgentDecisions(rows, {
  links = [],
  evidenceState = 'unverified',
} = {}) {
  if (!Array.isArray(rows)) return adapterResult(null, [issue('AGENT_DECISIONS_REQUIRED', '$', 'Agent decision response must be an array.')]);
  const records = [];
  const unlinked = [];
  const issues = [];
  addValidation(issues, validateAdapterPayload('agent-decisions', rows));
  rows.forEach((row, index) => {
    if (!row || typeof row !== 'object' || Array.isArray(row)) {
      issues.push(issue('AGENT_DECISION_ROW_INVALID', `$.rows[${index}]`, 'Agent decision row must be an object.'));
      return;
    }
    const sourceRef = sourceRecordRef(row);
    const link = explicitLink(row, links, sourceRef.ref);
    if (!link) {
      unlinked.push({
        sourceId: 'agent-decisions',
        sourceRecordId: sourceRef.ref,
        provenance: provenance('agent-decisions', {
          sourceRecordId: sourceRef.ref,
          evidenceState,
          asOf: nullableInstant(row.as_of ?? row.asOf),
          contentHash: sourceRef.contentHash,
        }),
        sourceRecord: structuredClone(row),
        linkState: sourceRef.ref ? 'unlinked' : 'identity_missing',
      });
      issues.push(issue(sourceRef.ref ? 'DECISION_LINK_UNVERIFIED' : 'DECISION_IDENTITY_MISSING', `$.rows[${index}]`,
        sourceRef.ref
          ? 'Decision source record is preserved without a run link; ticker/date is not used as a join key.'
          : 'Decision has no source ID or response hash and remains an unlinked source record.', 'warning'));
      return;
    }
    const result = decisionRecord(row, link, sourceRef, evidenceState, index);
    if (result.data) records.push(result.data);
    issues.push(...result.issues);
  });
  return adapterResult({records, unlinked}, issues);
}

function planRecord(row, link, sourceRef, evidenceState, index) {
  const issues = [];
  const planId = exactSourceId(link.planId) ?? exactSourceId(row.planId);
  const runId = exactSourceId(link.runId) ?? exactSourceId(row.runId);
  const policyVersion = exactSourceId(link.policyVersion) ?? exactSourceId(row.policyVersion);
  const symbol = exactSourceId(row.symbol) ?? exactSourceId(row.ticker) ?? exactSourceId(link.symbol);
  const venue = exactSourceId(row.venue) ?? exactSourceId(link.venue);
  const sessionDate = row.sessionDate ?? row.target_date ?? null;
  const basis = ['point-a', 'point-b', 'unknown'].includes(row.basis) ? row.basis : link.basis;
  if (!planId || !runId || !policyVersion || !symbol || !venue || !sessionDate
      || !['point-a', 'point-b', 'unknown'].includes(basis)) {
    return adapterResult(null, [issue('ORDER_PLAN_LINK_UNVERIFIED', `$.rows[${index}]`,
      'Plan is preserved as an unlinked source row until run, plan, policy, instrument, and basis IDs are explicit.')]);
  }
  const sourceRecordId = sourceRef.ref;
  const rowReason = row.reason;
  let reason = null;
  if (rowReason && typeof rowReason === 'object') {
    reason = structuredClone(rowReason);
  } else {
    reason = mappedReason(row, 'agent-order-plans', sourceRecordId, evidenceState, 'opinion.rationale');
  }
  const plan = {
    planId,
    runId,
    policyVersion,
    symbol,
    venue,
    sessionDate,
    basis,
    decisionId: exactSourceId(link.decisionId) ?? exactSourceId(row.decisionId),
    createdAt: nullableInstant(row.createdAt),
    activeAt: nullableInstant(row.activeAt),
    validUntil: nullableInstant(row.validUntil),
    side: ['buy', 'sell'].includes(row.side) ? row.side : null,
    action: typeof row.action === 'string' ? row.action
      : typeof row.opinion?.action === 'string' ? row.opinion.action : null,
    orderPrice: exactDecimal(row.orderPrice, `$.rows[${index}].orderPrice`, issues),
    quantity: exactDecimal(row.quantity, `$.rows[${index}].quantity`, issues),
    reason,
    evidenceRefs: Array.isArray(row.evidenceRefs) ? row.evidenceRefs.filter(item => typeof item === 'string')
      : Array.isArray(row.opinion?.evidence_ids) ? row.opinion.evidence_ids.filter(item => typeof item === 'string') : [],
    provenance: provenance('agent-order-plans', {
      sourceRecordId,
      evidenceState,
      asOf: nullableInstant(row.as_of ?? row.asOf),
      contentHash: sourceRef.contentHash,
    }),
    sourceMode: row.mode ?? null,
    sourceVersion: row.version ?? null,
    sourceOpinion: row.opinion ? structuredClone(row.opinion) : null,
  };
  addValidation(issues, validateOrderPlan(plan), `$.rows[${index}]`);
  return adapterResult(plan, issues);
}

export function normalizeAgentOrderPlans(payload, {
  links = [],
  evidenceState = 'unverified',
} = {}) {
  const rows = Array.isArray(payload) ? payload
    : Array.isArray(payload?.items) ? payload.items : null;
  if (!rows) return adapterResult(null, [issue('AGENT_ORDER_PLANS_REQUIRED', '$',
    'Agent order-plan response must be a summary array or a detail items array.')]);
  const plans = [];
  const unlinked = [];
  const issues = [];
  addValidation(issues, validateAdapterPayload('agent-order-plans', payload));
  rows.forEach((row, index) => {
    if (!row || typeof row !== 'object' || Array.isArray(row)) {
      issues.push(issue('AGENT_ORDER_PLAN_ROW_INVALID', `$.rows[${index}]`, 'Order-plan row must be an object.'));
      return;
    }
    const sourceRef = sourceRecordRef(row);
    const link = explicitLink(row, links, sourceRef.ref);
    const result = link ? planRecord(row, link, sourceRef, evidenceState, index) : adapterResult(null, []);
    if (result.data) {
      plans.push(result.data);
    } else {
      unlinked.push({
        sourceId: 'agent-order-plans',
        sourceRecordId: sourceRef.ref,
        provenance: provenance('agent-order-plans', {
          sourceRecordId: sourceRef.ref,
          evidenceState,
          asOf: nullableInstant(row.as_of ?? row.asOf),
          contentHash: sourceRef.contentHash,
        }),
        sourceRecord: structuredClone(row),
        linkState: sourceRef.ref ? 'unlinked' : 'identity_missing',
      });
      issues.push(issue(sourceRef.ref ? 'ORDER_PLAN_LINK_UNVERIFIED' : 'ORDER_PLAN_IDENTITY_MISSING', `$.rows[${index}]`,
        sourceRef.ref
          ? 'Plan source record is preserved; ticker/date/version is not used to join it to a run.'
          : 'Plan has no source ID or response hash and remains an unlinked source record.', 'warning'));
    }
    issues.push(...result.issues);
  });
  return adapterResult({plans, unlinked}, issues);
}

export function normalizePointBReplay(payload, {
  resultId = null,
  evidenceState = 'unverified',
} = {}) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return adapterResult(null, [issue('POINT_B_REPLAY_INVALID', '$', 'Point B replay result must be an object.')]);
  }
  const issues = [];
  addValidation(issues, validateAdapterPayload('point-b-replay', payload));
  const id = exactSourceId(payload.resultId) ?? exactSourceId(payload.id) ?? exactSourceId(resultId);
  const onEligibility = Object.hasOwn(payload, 'onEligibility') ? payload.onEligibility : null;
  const data = {
    sourceId: 'point-b-replay',
    sourceRecordId: id,
    ticker: payload.ticker ?? null,
    policy: payload.policy ?? null,
    dataset: payload.dataset ?? null,
    onEligibility,
    sourceProof: Object.hasOwn(payload, 'sourceProof') ? structuredClone(payload.sourceProof) : null,
    coverage: Object.hasOwn(payload, 'coverage') ? structuredClone(payload.coverage) : null,
    off: Object.hasOwn(payload, 'off') ? structuredClone(payload.off) : null,
    on: Object.hasOwn(payload, 'on') ? structuredClone(payload.on) : null,
    differencePctPoints: Object.hasOwn(payload, 'differencePctPoints') ? payload.differencePctPoints : null,
    daily: Object.hasOwn(payload, 'daily') ? structuredClone(payload.daily) : null,
    displayPerformance: {state: 'unverified', onReturnPct: null, differencePctPoints: null},
    sourceRecord: structuredClone(payload),
    provenance: provenance('point-b-replay', {sourceRecordId: id, evidenceState}),
  };
  if (!id) issues.push(issue('POINT_B_RESULT_ID_MISSING', '$.resultId', 'Replay result identity is missing.', 'warning'));
  if (onEligibility === null) issues.push(issue('POINT_B_ELIGIBILITY_MISSING', '$.onEligibility',
    'Replay eligibility is missing and remains unknown.', 'warning'));
  if (!payload.coverage || typeof payload.coverage !== 'object') issues.push(issue('POINT_B_COVERAGE_MISSING', '$.coverage',
    'Replay coverage is missing; the adapter will not reconstruct session counts.', 'warning'));
  if (!payload.off || typeof payload.off !== 'object') issues.push(issue('POINT_B_OFF_MISSING', '$.off',
    'OFF result is missing and remains unknown.', 'warning'));
  if (!payload.on || typeof payload.on !== 'object') issues.push(issue('POINT_B_ON_MISSING', '$.on',
    'ON result is missing and remains unknown.', 'warning'));
  if (evidenceState !== 'observed' && payload.on?.netPct !== null && payload.on?.netPct !== undefined) {
    issues.push(issue('POINT_B_ON_RETURN_NOT_OBSERVED', '$.on.netPct',
      'Raw ON value is preserved with its non-observed provenance and is not a measured performance claim.', 'warning'));
  } else if (payload.on?.netPct !== null && payload.on?.netPct !== undefined) {
    issues.push(issue('POINT_B_ON_RETURN_UNVERIFIED', '$.on.netPct',
      'Raw ON value is preserved, but the source eligibility proof has not been validated for display.', 'warning'));
  }
  return adapterResult(data, issues);
}
