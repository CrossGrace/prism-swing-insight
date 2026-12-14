import {validateMarketIntelligence} from '../contracts/contract.mjs';
import {
  adapterResult,
  addValidation,
  exactSourceId,
  issue,
  nullableInstant,
  provenance,
  validateAdapterPayload,
} from './common.mjs';

const availabilities = new Set(['available', 'partial', 'missing', 'unverified']);

function sourceFieldState(row, field) {
  if (!Object.hasOwn(row, field)) return 'unverified';
  return row[field] === null ? 'missing' : 'recorded';
}

function normalizeEvidence(rows, evidenceState, issues) {
  if (!Array.isArray(rows)) return [];
  return rows.map((row, index) => {
    if (!row || typeof row !== 'object' || Array.isArray(row)) {
      issues.push(issue('MARKET_EVIDENCE_INVALID', `$.evidence[${index}]`, 'Evidence source row must be an object.'));
      return null;
    }
    const evidenceId = exactSourceId(row.evidenceId) ?? exactSourceId(row.id);
    if (!evidenceId) {
      issues.push(issue('MARKET_EVIDENCE_ID_MISSING', `$.evidence[${index}]`,
        'Evidence without a source ID is preserved in sourceRecord and is not given a generated evidence ID.', 'warning'));
      return null;
    }
    return {
      evidenceId,
      kind: typeof row.kind === 'string' ? row.kind : 'unknown',
      title: typeof row.title === 'string' ? row.title : null,
      text: typeof row.text === 'string' ? row.text : null,
      url: typeof row.url === 'string' ? row.url : null,
      provenance: provenance('market-intelligence', {
        sourceRecordId: evidenceId,
        evidenceState: row.evidenceState ?? evidenceState,
        publishedAt: nullableInstant(row.publishedAt),
        capturedAt: nullableInstant(row.capturedAt),
        availableAt: nullableInstant(row.availableAt),
        asOf: nullableInstant(row.asOf),
        contentHash: row.contentHash,
      }),
      sourceFields: structuredClone(row),
    };
  }).filter(Boolean);
}

export function normalizeMarketIntelligence(payload, {
  symbol = null,
  sourceRecordId = null,
  evidenceState = 'unverified',
} = {}) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return adapterResult(null, [issue('MARKET_INTELLIGENCE_SOURCE_INVALID', '$',
      'Market-intelligence source response must be an object.')]);
  }
  const issues = [];
  addValidation(issues, validateAdapterPayload('market-intelligence', payload));
  const selectedSymbol = exactSourceId(payload.symbol) ?? exactSourceId(payload.ticker) ?? exactSourceId(symbol);
  if (!selectedSymbol) issues.push(issue('MARKET_SYMBOL_MISSING', '$.symbol',
    'Market-intelligence record has no explicit symbol context.'));
  const availability = availabilities.has(payload.availability) ? payload.availability : 'unverified';
  if (!availabilities.has(payload.availability)) {
    issues.push(issue('MARKET_AVAILABILITY_UNVERIFIED', '$.availability',
      'Source availability is not collapsed from enabled, macroAvailable, or absent records.', 'warning'));
  }
  const report = Object.hasOwn(payload, 'report') ? payload.report : null;
  const archive = Object.hasOwn(payload, 'archive') ? payload.archive : null;
  const macro = Object.hasOwn(payload, 'macro') ? payload.macro : null;
  for (const field of ['report', 'archive', 'macro']) {
    if (payload[field] !== undefined && payload[field] !== null
        && (typeof payload[field] !== 'object' || Array.isArray(payload[field]))) {
      issues.push(issue('MARKET_FIELD_TYPE_INVALID', `$.${field}`,
        'Source field is preserved verbatim and is not coerced into an object.'));
    }
  }
  const canonicalEvidence = normalizeEvidence(payload.evidence, evidenceState, issues);
  const sourceId = exactSourceId(payload.id) ?? exactSourceId(sourceRecordId);
  const record = {
    symbol: selectedSymbol ?? '',
    asOf: nullableInstant(payload.asOf),
    report: report && typeof report === 'object' && !Array.isArray(report) ? structuredClone(report) : null,
    archive: archive && typeof archive === 'object' && !Array.isArray(archive) ? structuredClone(archive) : null,
    macro: macro && typeof macro === 'object' && !Array.isArray(macro) ? structuredClone(macro) : null,
    availability,
    evidence: canonicalEvidence,
    provenance: provenance('market-intelligence', {
      sourceRecordId: sourceId,
      evidenceState,
      asOf: nullableInstant(payload.asOf),
    }),
    fieldStates: {
      report: sourceFieldState(payload, 'report'),
      archive: sourceFieldState(payload, 'archive'),
      macro: sourceFieldState(payload, 'macro'),
      evidence: Array.isArray(payload.evidence) ? 'recorded' : 'unverified',
    },
    sourceFields: structuredClone(payload),
  };
  const validation = validateMarketIntelligence(record);
  addValidation(issues, validation);
  return adapterResult(record, issues);
}
