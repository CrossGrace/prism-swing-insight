import {createHash} from 'node:crypto';
import {LADDER_DEFAULTS, RESTING_DEFAULTS} from '../../dashboard/swing/policy-lab/capital-ladder.mjs';
import {prepareReplay, validatePolicy} from '../../dashboard/swing/policy-lab/replay.mjs';
import {continuousSessionBounds} from '../../dashboard/swing/policy-lab/runtime/market.mjs';
import {recordedMacroOverlay} from '../../dashboard/swing/policy-lab/runtime/macro-overlay.mjs';

export const mode = 'swing-forward-paper';
export const minSessions = 20;
export const maxSessions = 60;
export const costs = Object.freeze([20, 30, 50].map(slip => ({slip, delay: 0})).concat({slip: 20, delay: 1}));
export const capital = 10_000_000;
export const isDate = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)
  && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
const hex = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const hasText = value => typeof value === 'string' && value.trim().length > 0 && value.length <= 300;
const localTime = (date, hours) => Date.parse(date + 'T' + hours + '+09:00');

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
  }
  return value;
}

export const digest = value => createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');

function wrap(body) {
  return {body, id: digest(body)};
}

function unwrap(record, kind) {
  if (!record?.body || record.body.kind !== kind || !hex(record.id) || record.id !== digest(record.body)) {
    throw new Error('Invalid ' + kind + ' digest or format.');
  }
  return record.body;
}

function tape(dates, first) {
  return {version: 1, ticker: '010060', validationStart: first, sessions: dates};
}

export function plan(input, engine, now = new Date()) {
  const {calendarSource, sessions, warmup, worstAllowedNetPct = null} = input ?? {};
  if (!Array.isArray(sessions) || sessions.length < minSessions || sessions.length > maxSessions
      || !sessions.every((day, index) => isDate(day) && (!index || sessions[index - 1] < day))
      || (worstAllowedNetPct !== null && !Number.isFinite(worstAllowedNetPct))
      || !hasText(calendarSource) || !Array.isArray(warmup) || !isDate(warmup[0])
      || warmup[0] >= sessions[0] || !hex(engine)
      || !(now.getTime() >= localTime(warmup[0], '16:20:00') && now.getTime() < localTime(sessions[0], '00:00:00'))) {
    throw new Error('Lock 20–60 ordered KST sessions before the first day, with a calendar source and prior completed warmup.');
  }
  const {search} = prepareReplay(tape([warmup, [sessions[0], warmup[1]]], sessions[0]));
  if (!search[0].complete) throw new Error('The warmup session is incomplete.');
  const signal = validatePolicy({...LADDER_DEFAULTS, entryMode: 'capitalLadder', entryDip: 4, targets: [3, 6, 9]});
  const resting = validatePolicy({...signal, ...RESTING_DEFAULTS, entryMode: 'restingLadder'});
  return wrap({kind: 'forward-plan', version: 1, mode, engine, lockedAt: now.toISOString(),
    sessions, calendarSource, warmup, worstAllowedNetPct, initialCapital: capital, costs, signal, resting});
}

export function checkedPlan(record, engine) {
  const body = unwrap(record, 'forward-plan');
  if (body.version !== 1 || body.mode !== mode || engine !== body.engine
      || plan(body, engine, new Date(body.lockedAt)).id !== record.id) {
    throw new Error('The engine or locked study plan differs from the original.');
  }
  return body;
}

function normalizeDay(study, input, expectedDay, now) {
  const {day, bars, source, macro = [], apiCostKrw = null, noMacroEventSource = null, gapSource = null} = input ?? {};
  if (!expectedDay || day !== expectedDay || !hasText(source) || !Array.isArray(bars)
      || (gapSource !== null && !hasText(gapSource))
      || (noMacroEventSource !== null && !hasText(noMacroEventSource))
      || (apiCostKrw !== null && (!Number.isFinite(apiCostKrw) || apiCostKrw < 0))) {
    throw new Error('Provide the next planned session with a source, minute bars and optional nonnegative Luna cost.');
  }
  const {validation} = prepareReplay(tape([study.warmup, [day, bars]], day));
  const bounds = continuousSessionBounds(bars);
  const cutoff = bounds && localTime(day, '00:00:00') + (bounds.last + 1) * 60_000;
  const closingLabel = bounds && String(Math.floor(bounds.last / 60)) + '1900';
  if (!validation[0].complete || !bounds || bars.length > bounds.last - bounds.first + 1
      || bars.at(-1)[0] !== closingLabel
      || !(cutoff <= now.getTime() && now.getTime() < localTime(day, '00:00:00') + 86_400_000)) {
    throw new Error('Capture a complete continuous-session tape after its last minute and on the same KST date.');
  }
  recordedMacroOverlay(macro);
  if ((macro.length && noMacroEventSource) || !macro.every(item => item.target_session === day && Date.parse(item.requested_at) >= Date.parse(study.lockedAt)
      && Date.parse(item.completed_at) < cutoff)) {
    throw new Error('Luna observations must target this planned day and complete after the study lock and before the tape cutoff.');
  }
  const observedMinutes = new Set(bars.map(([label]) => label));
  let missingMinutes = 0;
  for (let minute = bounds.first; minute <= bounds.last; minute++) {
    const label = String(Math.floor(minute / 60)).padStart(2, '0') + String(minute % 60).padStart(2, '0') + '00';
    if (!observedMinutes.has(label)) missingMinutes++;
  }
  return {day, bars, source: source.trim(), macro, apiCostKrw, noMacroEventSource, gapSource, missingMinutes};
}

export function capture(locked, previous, input, now = new Date()) {
  const study = locked.body;
  const index = previous ? previous.body.index + 1 : 0;
  const payload = normalizeDay(study, input, study.sessions[index], now);
  return wrap({kind: 'forward-capture', planId: locked.id, previousId: previous?.id ?? locked.id,
    index, capturedAt: now.toISOString(), ...payload});
}

export function checkCaptures(locked, supplied) {
  let previous;
  const observations = new Set();
  for (const row of supplied) {
    const body = unwrap(row, 'forward-capture');
    const expected = capture(locked, previous, body, new Date(body.capturedAt));
    if (row.id !== expected.id) throw new Error('Forward capture chain, plan or ordering differs from the original.');
    for (const item of body.macro) {
      if (observations.has(item.request_id)) throw new Error('Duplicate Luna observation across forward captures.');
      observations.add(item.request_id);
    }
    previous = row;
  }
  return supplied.map(row => row.body);
}

export function preparedTape(study, captures) {
  if (!captures.length) return [];
  return prepareReplay(tape([study.warmup, ...captures.map(({day, bars}) => [day, bars])], captures[0].day)).validation;
}
