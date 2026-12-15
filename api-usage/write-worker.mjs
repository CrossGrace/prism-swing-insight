import {parentPort, workerData} from 'node:worker_threads';
import {createApiUsageLedger} from './ledger.mjs';

let ledger;

function getLedger() {
  ledger ??= createApiUsageLedger({databasePath: workerData.databasePath});
  return ledger;
}

function closeLedger() {
  const active = ledger;
  if (!active) return;
  active.close();
  if (ledger === active) ledger = undefined;
}

parentPort.on('message', message => {
  try {
    if (message.operation === 'attempt') getLedger().recordAttempt(message.value);
    else if (message.operation === 'coverage') getLedger().recordVerifiedCoverage(message.value);
    else if (message.operation !== 'flush') throw new Error('Unknown API usage writer operation.');
    closeLedger();
    parentPort.postMessage({id: message.id, ok: true});
  } catch {
    try { closeLedger(); } catch {}
    parentPort.postMessage({id: message.id, ok: false});
  }
});
