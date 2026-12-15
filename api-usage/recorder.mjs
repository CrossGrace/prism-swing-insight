import {randomBytes} from 'node:crypto';
import {Worker} from 'node:worker_threads';
import {getApiUsageDatabasePath} from './ledger.mjs';
import {
  apiUsageProviderTransport,
  dispatchPreparedApiUsageProviderRequest,
  prepareApiUsageProviderRequest,
} from './provider-transport.mjs';
import {recordApiUsageTelemetryGap, reserveApiUsageTelemetryIntent} from './reliability.mjs';

export {apiUsageProviderTransport} from './provider-transport.mjs';

let writer;
let writerDatabasePath;
let nextMessageId = 1;
const pending = new Map();
const intentionallyStopping = new WeakSet();
let telemetryUnreliable = false;

export function isApiUsageRealProviderTransport(fetcher) {
  return typeof fetcher === 'function' && fetcher === apiUsageProviderTransport;
}

function noteTelemetryUnreliable() {
  telemetryUnreliable = true;
}

function persistGap(value, databasePath) {
  noteTelemetryUnreliable();
  try { recordApiUsageTelemetryGap(value, databasePath ?? writerDatabasePath ?? getApiUsageDatabasePath()); }
  catch {}
}

function attemptGap(attempt, databasePath) {
  persistGap({provider: attempt.provider, source: attempt.source,
    from: attempt.startedAt, through: attempt.startedAt}, databasePath);
}

function coverageGaps(value, databasePath) {
  persistGap(value, databasePath);
}

function rejectPending(markFailure = true) {
  if (markFailure) noteTelemetryUnreliable();
  for (const request of pending.values()) {
    if (markFailure) request.markFailure();
    request.reject(new Error('API usage writer unavailable.'));
  }
  pending.clear();
}

function getWriter() {
  if (writer) return writer;
  const databasePath = getApiUsageDatabasePath();
  writerDatabasePath = databasePath;
  const next = new Worker(new URL('./write-worker.mjs', import.meta.url), {
    workerData: {databasePath},
  });
  next.unref();
  next.on('message', message => {
    const request = pending.get(message.id);
    if (!request) return;
    pending.delete(message.id);
    if (message.ok) request.resolve();
    else {
      request.markFailure();
      request.reject(new Error('API usage writer rejected a record.'));
    }
    if (!pending.size) next.unref();
  });
  next.on('error', () => rejectPending());
  next.on('exit', code => {
    if (writer === next) writer = undefined;
    if (code !== 0 && !intentionallyStopping.has(next)) rejectPending();
  });
  writer = next;
  return next;
}

function send(operation, value, markFailure = () => {}) {
  const id = nextMessageId++;
  const activeWriter = getWriter();
  return new Promise((resolve, reject) => {
    pending.set(id, {resolve, reject, markFailure});
    try {
      activeWriter.ref();
      activeWriter.postMessage({id, operation, value});
    }
    catch {
      markFailure();
      pending.delete(id);
      reject(new Error('API usage writer unavailable.'));
      if (!pending.size) activeWriter.unref();
    }
  });
}

export function enqueueApiUsageAttempt(attempt) {
  const markFailure = () => attemptGap(attempt, writerDatabasePath);
  try { void send('attempt', attempt, markFailure).catch(noteTelemetryUnreliable); }
  catch { markFailure(); }
}

async function persistApiUsageAttempt(attempt) {
  const databasePath = writerDatabasePath ?? getApiUsageDatabasePath();
  await send('attempt', attempt, () => attemptGap(attempt, databasePath));
}

export function enqueueApiUsageCoverage(value) {
  const markFailure = () => coverageGaps(value, writerDatabasePath);
  try { void send('coverage', value, markFailure).catch(noteTelemetryUnreliable); }
  catch { markFailure(); }
}

export async function flushApiUsageWrites() {
  if (writer) await send('flush');
  if (telemetryUnreliable) throw new Error('API usage telemetry writes failed.');
}

export async function shutdownApiUsageWriter() {
  const activeWriter = writer;
  if (!activeWriter) return;
  try { await send('flush'); } catch {}
  if (writer === activeWriter) {
    writer = undefined;
    intentionallyStopping.add(activeWriter);
    if (pending.size) rejectPending();
    await activeWriter.terminate();
  }
}

function asCanonicalInstant(value) {
  const instant = value instanceof Date ? value : new Date(value);
  const milliseconds = instant.getTime();
  return Number.isFinite(milliseconds) ? new Date(milliseconds).toISOString() : null;
}

async function finalizeAttempt(recordAttempt, attempt, releaseIntent) {
  try {
    await recordAttempt(attempt);
  } catch {
    if (recordAttempt === persistApiUsageAttempt) noteTelemetryUnreliable();
    return;
  }
  try { await releaseIntent(); }
  catch { noteTelemetryUnreliable(); }
}

function abortError(reason) {
  if (reason instanceof Error) return reason;
  return new DOMException('The operation was aborted.', 'AbortError');
}

/**
 * Wrap only a transport that the provider call site classified as a real dispatch.
 * Injected and synthetic transports pass through without telemetry.
 */
export function apiUsageFetch(fetcher, provider, source, {
  clock = () => new Date(), recordAttempt = persistApiUsageAttempt, providerDispatch = false,
  reserveIntent = attempt => reserveApiUsageTelemetryIntent(attempt, getApiUsageDatabasePath()),
} = {}) {
  if (!providerDispatch) return fetcher;
  return async (input, init) => {
    const realProviderTransport = fetcher === apiUsageProviderTransport;
    let prepared;
    if (realProviderTransport) prepared = prepareApiUsageProviderRequest(input, init);
    else if ((init?.signal ?? input?.signal)?.aborted) return fetcher(input, init);

    let startedAt;
    try { startedAt = asCanonicalInstant(clock()); }
    catch { throw new Error('API usage dispatch timestamp unavailable. Provider request was not sent.'); }
    if (!startedAt) throw new Error('API usage dispatch timestamp unavailable. Provider request was not sent.');

    let attemptId;
    try { attemptId = 'au_' + randomBytes(16).toString('hex'); }
    catch { throw new Error('API usage dispatch identity unavailable. Provider request was not sent.'); }
    const attempt = {
      attemptId,
      provider,
      startedAt,
      outcome: 'unresolved',
      source,
    };

    let releaseIntent;
    try { releaseIntent = await reserveIntent(attempt); }
    catch {
      noteTelemetryUnreliable();
      throw new Error('API usage dispatch fence unavailable. Provider request was not sent.');
    }
    if (typeof releaseIntent !== 'function') {
      noteTelemetryUnreliable();
      throw new Error('API usage dispatch fence unavailable. Provider request was not sent.');
    }

    if (prepared?.signal?.aborted) {
      try { await releaseIntent(); }
      catch { noteTelemetryUnreliable(); }
      throw abortError(prepared.signal.reason);
    }

    let responsePromise;
    try {
      responsePromise = realProviderTransport
        ? dispatchPreparedApiUsageProviderRequest(prepared)
        : fetcher(input, init);
    }
    catch (error) {
      void finalizeAttempt(recordAttempt, {...attempt, outcome: 'transport_failure'}, releaseIntent)
        .catch(noteTelemetryUnreliable);
      throw error;
    }
    let response;
    try {
      response = await responsePromise;
    } catch (error) {
      void finalizeAttempt(recordAttempt, {...attempt, outcome: 'transport_failure'}, releaseIntent)
        .catch(noteTelemetryUnreliable);
      throw error;
    }
    let status;
    try { status = Number(response?.status); }
    catch {
      void finalizeAttempt(recordAttempt, attempt, releaseIntent).catch(noteTelemetryUnreliable);
      return response;
    }
    if (Number.isInteger(status) && status >= 200 && status < 300) {
      void finalizeAttempt(recordAttempt, {...attempt, outcome: 'success'}, releaseIntent)
        .catch(noteTelemetryUnreliable);
    } else if (Number.isInteger(status) && status >= 100 && status <= 599) {
      void finalizeAttempt(recordAttempt, {...attempt, outcome: 'http_failure'}, releaseIntent)
        .catch(noteTelemetryUnreliable);
    } else void finalizeAttempt(recordAttempt, attempt, releaseIntent).catch(noteTelemetryUnreliable);
    return response;
  };
}
