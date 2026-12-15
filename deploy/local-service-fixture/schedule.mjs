const KST_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?\+09:00$/;
const SESSION_DATE = /^\d{4}-\d{2}-\d{2}$/;

function parseKstInstant(value, label) {
  if (typeof value !== 'string' || !KST_INSTANT.test(value) || !Number.isFinite(Date.parse(value))) {
    throw new Error(label + '_must_be_kst');
  }
  return Date.parse(value);
}

function lateInput(inputs, scheduledAt, sessionDate) {
  for (const input of inputs) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) return true;
    if (input.sessionDate !== sessionDate || input.phase === 'late') return true;
    if (input.phase !== 'preopen' || typeof input.availableAt !== 'string') return true;
    try {
      if (parseKstInstant(input.availableAt, 'input_available_at') > scheduledAt) return true;
    } catch {
      return true;
    }
  }
  return false;
}

/** Pure 08:00 KST slot decision for the explicit offline fixture mode. */
export function evaluateSyntheticCollectionSlot(input) {
  if (input?.mode !== 'synthetic-fixture') throw new Error('synthetic_fixture_mode_required');
  const sessionDate = input.sessionDate;
  if (typeof sessionDate !== 'string' || !SESSION_DATE.test(sessionDate)
      || new Date(sessionDate + 'T00:00:00Z').toISOString().slice(0, 10) !== sessionDate) {
    throw new Error('session_date_invalid');
  }
  const now = parseKstInstant(input.nowKst, 'clock');
  const scheduledAtText = sessionDate + 'T08:00:00+09:00';
  const scheduledAt = parseKstInstant(scheduledAtText, 'scheduled_at');
  const items = Array.isArray(input.inputs) ? input.inputs : [];

  if (input.alreadyRun === true) {
    return {status: 'already_run', sessionDate, scheduledAt: scheduledAtText,
      phase: lateInput(items, scheduledAt, sessionDate) || input.alreadyRunPhase === 'late' ? 'late' : 'preopen'};
  }
  if (now < scheduledAt) {
    return {status: 'waiting', sessionDate, scheduledAt: scheduledAtText, phase: null};
  }
  if (now > scheduledAt) {
    return {status: 'missed_slot', reason: 'service_started_after_slot', sessionDate,
      scheduledAt: scheduledAtText, phase: lateInput(items, scheduledAt, sessionDate) ? 'late' : null};
  }

  const prerequisites = input.prerequisites;
  const required = ['serviceReady', 'storageReady', 'requiredInputsReady'];
  if (!prerequisites || required.some(key => prerequisites[key] !== true)) {
    return {status: 'missed_slot', reason: 'prerequisite_not_ready', sessionDate,
      scheduledAt: scheduledAtText, phase: lateInput(items, scheduledAt, sessionDate) ? 'late' : null};
  }
  if (!items.length) {
    return {status: 'missed_slot', reason: 'required_input_missing', sessionDate,
      scheduledAt: scheduledAtText, phase: null};
  }
  if (lateInput(items, scheduledAt, sessionDate)) {
    return {status: 'blocked_late_input', reason: 'input_not_available_preopen', sessionDate,
      scheduledAt: scheduledAtText, phase: 'late'};
  }
  return {status: 'fixture_ready', sessionDate, scheduledAt: scheduledAtText, phase: 'preopen'};
}
