import {archivePort, openArchive} from './handlers/mi-reader.mjs';
import {archiveOnly} from '../dashboard/swing/gui/mi-options.mjs';
import {digest} from '../tools/local_market_intelligence_verification.mjs';
import {isAgentDay} from '../dashboard/swing/policy-lab/runtime/agentic-decisions.mjs';
import {kstDate} from '../dashboard/swing/policy-lab/runtime/macro-context.mjs';
import {timestamp} from '../dashboard/swing/policy-lab/runtime/v3-market.mjs';

export class PaperError extends Error {}
export function check(ok, code = 'MI_SCHEMA') {
  if (!ok) throw new PaperError(code);
}

// Date.parse truncates WS0012 microseconds. Keep them in sortable UTC form.
export function utc(value) {
  // The service normalizes row times but preserves original nested ISO offsets.
  if (typeof value === 'string') value = value.replace(' ', 'T').replace(/([+-]\d{2})$/, '$1:00');
  const ms = timestamp(value);
  check(Number.isFinite(ms) && !/T24:|-00:00$/.test(value));
  const fraction = (value.match(/\.(\d+)/)?.[1] ?? '').padEnd(6, '0');
  return new Date(ms).toISOString().slice(0, 20) + fraction + 'Z';
}

const text = s => typeof s === 'string' && !!s.trim() && s.length <= 4000;
const isDigest = s => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s);

const fred = new Set(['NASDAQCOM','SP500','DEXKOUS','DGS2','DGS10','VIXCLS','CPIAUCSL','UNRATE','DFEDTARU']);

// WS0012 DAILY uses the actual observation instant when present, but a FRED
// vintage still has day precision and must have ended in UTC.
export function validateMetadata(node, available, day, depth = 0) {
  check(depth < 16);
  if (!node || typeof node !== 'object') return;
  for (const [field, value] of Object.entries(node)) {
    if (value == null) continue;
    const name = field.replaceAll('_', '').toLowerCase();
    if (name === 'observationdate' && node.observedAt != null) {
      check(isAgentDay(value));
      check(value <= day && value <= kstDate(Date.parse(utc(node.observedAt))), 'MI_FUTURE');
    } else if (['date','reportdate','observationdate','publisheddate','lastupdated'].includes(name)
        || (name === 'vintage' && fred.has(node.id))) {
      if (name === 'observationdate') check(value <= day, 'MI_FUTURE');
      check(isAgentDay(value));
      check(value + 'T23:59:59.999999Z' <= available, 'MI_FUTURE');
    }
    if (/^(available|generated|published|lastupdated|observed|captured|collected|received|inserted|updated)at$/.test(name)) {
      node[field] = utc(value);
      check(node[field] <= available, 'MI_FUTURE');
    }
    validateMetadata(value, available, day, depth + 1);
  }
}

function project(row, date, asOf, maxAgeMs) {
  const {id, kind, entity, day, source, slot, vintage, origin, payload} = row;
  check(day === date, day > date ? 'MI_FUTURE' : 'MI_STALE');
  check(row.quality === 'complete', 'MI_INCOMPLETE');
  check(payload?.phase !== 'late' || kind === 'summary', 'MI_LATE');
  check(isDigest(id) && isDigest(vintage) && slot === 'daily' && ['late','reconstructed'].includes(origin)
    && ['late','preopen','reconstructed'].includes(payload?.phase));
  const captured = utc(row.captured), available = utc(row.available), inserted = utc(row.inserted);
  check(captured <= available && kstDate(Date.parse(available)) >= day);
  check(available <= asOf && inserted <= asOf, 'MI_FUTURE');
  const ageMs = Date.parse(asOf) - Date.parse(captured);
  check(ageMs <= maxAgeMs, 'MI_STALE');
  // Canonicalize timestamps on the parsed response before binding even non-displayed fields.
  validateMetadata(payload, available, day);
  const items = kind === 'summary' ? (entity === 'GLOBAL' ? payload.content?.items : payload.content)
    : kind === 'market' ? payload.indicators : payload.sections;
  check(Array.isArray(items) && items.length > 0, 'MI_MISSING');
  // Keep only attributable facts. Do not forward arbitrary provider fields or URL credentials.
  const facts = items.map(item => {
    if (kind === 'market') {
      check(text(item?.id) && text(item.source) && Number.isFinite(item.value)
        && isAgentDay(item.observationDate) && !['missing','error'].includes(item.status));
      return {id: item.id, value: item.value, source: item.source, observationDate: item.observationDate};
    }
    const summary = entity === 'GLOBAL' ? item?.text : item?.summary;
    check(text(summary) && Array.isArray(item.sources) && item.sources.length);
    const sources = item.sources.map(s => {
      check(text(s?.url) && URL.canParse(s.url));
      const link = new URL(s.url);
      check(link.protocol === 'https:' && !link.username && !link.password);
      return link.origin + link.pathname;
    });
    return {summary, sources};
  });
  check(payload.provider == null || text(payload.provider));
  return {id, kind, entity, day, source, vintage, origin, captured, available, inserted, ageMs,
    payloadHash: digest(payload), phase: payload.phase, provider: payload.provider ?? null, facts};
}

export async function readArchive(port, route, params, get = openArchive) {
  check(port, 'MI_CONFIG');
  try {
    const response = await get(port, route, params);
    if (response.statusCode !== 200 || !response.headers['content-type']?.startsWith('application/json')) {
      response.destroy();
      throw new PaperError(response.statusCode === 503 ? 'MI_UNAVAILABLE' : 'MI_HTTP');
    }
    const chunks = [];
    let bytes = 0;
    for await (const chunk of response) {
      bytes += chunk.length;
      check(bytes <= 1024 * 1024, 'MI_TOO_LARGE');
      chunks.push(chunk);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch (error) {
    if (error instanceof PaperError) throw error;
    throw new PaperError(error instanceof SyntaxError ? 'MI_SCHEMA' : 'MI_TRANSPORT');
  }
}

export async function paperEvidence({env = process.env, get = openArchive, maxAgeMs}, {ticker, date, asOf}) {
  const stock = 'KR.' + ticker;
  const view = await readArchive(archivePort(env), 'today', {entity: stock, asOf, limit: '8'}, get);
  check(view?.api === 1 && view.schema === 1, 'MI_VERSION');
  check(view.lane !== 'fixture', 'MI_FIXTURE');
  check(view.lane === 'archive' && view.pit === false && Array.isArray(view.current)
    && Array.isArray(view.issues) && Array.isArray(view.previous));
  check(archiveOnly(view), 'MI_FIXTURE');
  check(view.date === date && utc(view.asOf) === asOf, 'MI_ASOF');
  check(view.current.every(r => r && typeof r === 'object' && !Array.isArray(r)));
  check(view.currentNext === null && view.issuesNext === null, 'MI_INCOMPLETE');
  // An absent optional release does not invalidate two complete DAILY reports.
  // 'no_data' alone is not evidence that a market was closed.
  for (const issue of view.issues) {
    check(issue?.day === date && utc(issue.at) <= asOf && isDigest(issue.job), 'MI_RECEIPT');
    check(issue.source === 'fred' && issue.status === 'missing' && issue.reason === 'no_data'
      && typeof issue.target === 'string' && issue.target.endsWith('/daily')
      && fred.has(issue.target.slice(0, -6)), 'MI_INCOMPLETE');
  }
  const evidence = [['market', 'GLOBAL'], ['stock', stock]].map(([kind, entity]) => {
    const rows = view.current.filter(r => r?.kind === kind && r.entity === entity && r.source === 'DAILY');
    check(rows.length, 'MI_MISSING');
    check(rows.length === 1, 'MI_AMBIGUOUS');
    return project(rows[0], date, asOf, maxAgeMs);
  });
  check(evidence[0].id !== evidence[1].id);
  // Optional, bounded history. An import made after the cutoff is never context,
  // even if /today gives it an earlier public availability date.
  const used = new Set();
  for (const row of view.previous.slice(0, 8)) {
    if (row?.kind !== 'summary' || row.source !== 'DAILY' || !['GLOBAL', stock].includes(row.entity)
        || used.has(row.entity) || row.quality !== 'complete' || !isAgentDay(row.day) || row.day >= date) continue;
    try {
      const prior = project(row, row.day, asOf, Infinity);
      check(!evidence.some(e => e.id === prior.id), 'MI_AMBIGUOUS');
      evidence.push(prior);
      used.add(row.entity);
    } catch (error) {
      if (!(error instanceof PaperError)) throw error;
    }
  }
  return evidence;
}
