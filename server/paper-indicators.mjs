// v1 indicator points omit insertion times. Bind each revision to the exact
// chart rows already accepted by the paper cutoff and KRX close checks.
import {digest} from '../tools/local_market_intelligence_verification.mjs';
import {check, PaperError, utc} from './paper-intelligence.mjs';

const version = 'mi-daily-indicators-read-v1';
const configHash = 'cd4fe8715ae8df540329f7475b6e8a60bbc4d1952cf8a60a8bd4f96f086b8540';
const windows = {ma1:5, ma2:20, ichimoku_conversion:9};

const usable = r => r && r.decisionEligible !== false && r.pit !== true
  && !r.stale && !r.failed && !r.missing && !['stale','failed','error','missing'].includes(r.status);

function verifiedPoint(name, period, p, bars, sessions, days, asOf) {
  const used = bars.slice(-period), last = used.at(-1);
  const meta = sessions.get(last.id);
  const {calendar_source,calendar_revision,calendar_quality,sequence} = meta;
  check([calendar_source,calendar_revision].every(s => typeof s === 'string' && s.length && s.length <= 128)
    && Number.isSafeInteger(sequence) && sequence <= 10000000 && sequence >= used.length-1);
  const calendar = {calendar_source,calendar_revision,calendar_quality,sequence};
  if (meta.exchange_session_close_at != null)
    calendar.exchange_session_close_at = utc(meta.exchange_session_close_at).replace('Z','+00:00');
  for (const [i,b] of used.entries()) {
    const s = sessions.get(b.id);
    check(b.day === days.at(i-used.length) && b.origin === last.origin && s?.calendar_quality === 'complete'
      && s.calendar_source === calendar_source && s.calendar_revision === calendar_revision
      && s.sequence === sequence-used.length+1+i);
  }
  const inputs = used.map(b => b.id);
  const sourceRevision = digest([version,last.source,last.provider,last.origin,last.basis,configHash,name,inputs,calendar]);
  const max = key => used.map(b => b[key]).sort().at(-1);
  const captured = max('captured'), available = max('available'), inserted = max('inserted');
  check(usable(p) && p.source_revision === sourceRevision && p.source_quality === 'complete'
    && p.plot_source_date === last.day && p.plot_date === last.day && p.plot_status === 'same_day'
    && p.displacement_sessions === 0 && utc(p.captured_at) === captured && utc(p.t) === captured
    && utc(p.available_at) === available && available <= asOf && inserted <= asOf);
  if (used.length < period) {
    check(p.ready === false && p.readiness === 'warming_up' && p.value === null);
    return null;
  }
  const raw = used.map(b => b.facts[0]);
  const value = name === 'ichimoku_conversion'
    ? (Math.max(...raw.map(b => b.high))+Math.min(...raw.map(b => b.low)))/2
    : raw.reduce((sum,b) => sum+b.close,0)/period;
  check(p.ready === true && p.readiness === 'ready' && Number.isFinite(value) && p.value === value);
  return {id:digest([last.entity,sourceRevision,value]), kind:'indicator', entity:last.entity, day:last.day,
    source:last.source, provider:last.provider, sourceRevision, origin:'derived', inputOrigin:last.origin,
    version,configHash,basis:last.basis,captured,available,inserted,ageMs:Date.parse(asOf)-Date.parse(captured),
    facts:[{name,period,value,inputs}]};
}

export function priorIndicators(view, bars, sessions, days, asOf) {
  const points = [], status = {};
  const last = bars.at(-1), item = view?.items?.[0];
  if (view?.entity !== last.entity || view.inputReadiness !== 'session_calendar_verified'
    || view.itemsNext !== null || !Array.isArray(view.items) || view.items.length !== 1
    || item?.d !== days.at(-1) || item.d !== last.day || item.bar_quality !== 'complete'
    || item.vintage !== last.vintage || item.barFinality != null
    || Object.entries(last.facts[0]).some(([key,v]) => item.raw?.[key] !== v)
    || view.configHash !== configHash || item.config_hash !== configHash
    || ![view,item].every(r => usable(r) && r.version === version && r.provider === last.provider && r.source === last.source
      && r.origin === last.origin && r.priceBasis === last.basis && r.config && digest(r.config) === configHash))
    return {points,status:{response:view ? 'unverified' : 'unavailable'}};
  for (const [name,period] of Object.entries(windows)) {
    try {
      const point = verifiedPoint(name,period,item.points?.[name],bars,sessions,days,asOf);
      status[name] = point ? 'ready' : 'warming_up';
      if (point) points.push(point);
    } catch (e) {
      if (!(e instanceof PaperError)) throw e;
      status[name] = 'unverified';
    }
  }
  return {points,status};
}
