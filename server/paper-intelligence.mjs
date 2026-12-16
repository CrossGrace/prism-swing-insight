import {digest} from '../tools/local_market_intelligence_verification.mjs';
import {isAgentDay} from '../dashboard/swing/policy-lab/runtime/agentic-decisions.mjs';
import {timestamp} from '../dashboard/swing/policy-lab/runtime/v3-market.mjs';

export class PaperError extends Error {}
export function check(ok, code = 'MI_SCHEMA') {
  if (!ok) throw new PaperError(code);
}

// Date.parse truncates WS0012 microseconds. Keep them in sortable UTC form.
export function utc(value) {
  const ms = timestamp(value);
  check(Number.isFinite(ms) && !/T24:|-00:00$/.test(value));
  const fraction = (value.match(/\.(\d+)/)?.[1] ?? '').padEnd(6, '0');
  return new Date(ms).toISOString().slice(0, 20) + fraction + 'Z';
}

const text = s => typeof s === 'string' && !!s.trim() && s.length <= 4000;
const isDigest = s => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s);

// Match the v1 DAILY importer's conservative end-of-UTC-day rule.
function validateMetadata(node, available, depth = 0) {
  check(depth < 16);
  if (!node || typeof node !== 'object') return;
  for (const [field, value] of Object.entries(node)) {
    if (value == null) continue;
    const name = field.replaceAll('_', '').toLowerCase();
    if (['fixture','mock','synthetic','simulation'].includes(name)) check(!value, 'MI_FIXTURE');
    if (['provider','source','origin','lane','mode','sourceclass'].includes(name))
      check(!/^(fixture|mock|synthetic|simulation)$/i.test(String(value).trim()), 'MI_FIXTURE');
    if (['date','reportdate','observationdate','publisheddate','lastupdated'].includes(name)) {
      check(isAgentDay(value));
      check(value + 'T23:59:59.999999Z' <= available, 'MI_FUTURE');
    }
    if (/^(available|generated|published|lastupdated|observed|captured|collected|received|inserted|updated)at$/.test(name)) {
      node[field] = utc(value);
      check(node[field] <= available, 'MI_FUTURE');
    }
    validateMetadata(value, available, depth + 1);
  }
}

function project(row, date, asOf, maxAgeMs) {
  const {id, kind, entity, day, source, slot, vintage, origin, payload} = row;
  check(origin !== 'fixture', 'MI_FIXTURE');
  check(day === date, day > date ? 'MI_FUTURE' : 'MI_STALE');
  check(row.quality === 'complete', 'MI_INCOMPLETE');
  check(isDigest(id) && isDigest(vintage) && slot === 'daily' && ['late','reconstructed'].includes(origin)
    && ['late','preopen','reconstructed'].includes(payload?.phase));
  const captured = utc(row.captured), available = utc(row.available), inserted = utc(row.inserted);
  check(captured <= available);
  check(available <= asOf && inserted <= asOf, 'MI_FUTURE');
  const ageMs = Date.parse(asOf) - Date.parse(captured);
  check(ageMs <= maxAgeMs, 'MI_STALE');
  // Canonicalize timestamps on the parsed response before binding even non-displayed fields.
  validateMetadata(payload, available);
  const items = kind === 'market' ? payload.indicators : payload.sections;
  check(Array.isArray(items) && items.length > 0, 'MI_MISSING');
  // Keep only attributable facts. Do not forward arbitrary provider fields or URL credentials.
  const facts = items.map(item => {
    if (kind === 'market') {
      check(text(item?.id) && text(item.source) && Number.isFinite(item.value)
        && isAgentDay(item.observationDate) && !['missing','error'].includes(item.status));
      return {id: item.id, value: item.value, source: item.source, observationDate: item.observationDate};
    }
    check(text(item?.summary) && Array.isArray(item.sources) && item.sources.length);
    const sources = item.sources.map(s => {
      check(text(s?.url) && URL.canParse(s.url));
      const link = new URL(s.url);
      check(link.protocol === 'https:' && !link.username && !link.password);
      return link.origin + link.pathname;
    });
    return {summary: item.summary, sources};
  });
  check(payload.provider == null || text(payload.provider));
  return {id, kind, entity, day, source, vintage, origin, captured, available, inserted, ageMs,
    payloadHash: digest(payload), phase: payload.phase, provider: payload.provider ?? null, facts};
}

async function today(port, entity, asOf, get) {
  check(Number.isInteger(port) && port > 0 && port <= 65535, 'MI_CONFIG');
  const url = 'http://127.0.0.1:' + port + '/v1/today?' + new URLSearchParams({entity, asOf, limit: '1'});
  try {
    const response = await get(url, {method: 'GET', redirect: 'error', credentials: 'omit',
      cache: 'no-store', signal: AbortSignal.timeout(3000)});
    if (response.status !== 200) {
      await response.body?.cancel();
      throw new PaperError(response.status === 503 ? 'MI_UNAVAILABLE' : 'MI_HTTP');
    }
    const chunks = [];
    let bytes = 0;
    for await (const chunk of response.body) {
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

export async function paperEvidence({port, get = fetch, maxAgeMs}, {ticker, date, asOf}) {
  const stock = 'KR.' + ticker;
  const view = await today(port, stock, asOf, get);
  check(view?.api === 1 && view.schema === 1, 'MI_VERSION');
  check(view.lane !== 'fixture', 'MI_FIXTURE');
  check(view.lane === 'archive' && view.pit === false && Array.isArray(view.current)
    && Array.isArray(view.issues));
  check(view.date === date && utc(view.asOf) === asOf, 'MI_ASOF');
  check(view.current.every(r => r && typeof r === 'object' && !Array.isArray(r)));
  check(view.currentNext === null && view.issuesNext === null && !view.issues.length, 'MI_INCOMPLETE');
  const evidence = [['market', 'GLOBAL'], ['stock', stock]].map(([kind, entity]) => {
    const rows = view.current.filter(r => r?.kind === kind && r.entity === entity && r.source === 'DAILY');
    check(rows.length, 'MI_MISSING');
    check(rows.length === 1, 'MI_AMBIGUOUS');
    return project(rows[0], date, asOf, maxAgeMs);
  });
  check(evidence[0].id !== evidence[1].id);
  return evidence;
}
