import {chmodSync, lstatSync, mkdirSync, statSync} from 'node:fs';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {pathToFileURL} from 'node:url';
import {prismStorageRoot} from '../tools/prism_local_store.mjs';
import {API_USAGE_SOURCES_BY_PROVIDER, isApiUsageAttempt} from './contract.mjs';

const databases = new Map();
const coverageSources = new Set(Object.entries(API_USAGE_SOURCES_BY_PROVIDER)
  .flatMap(([provider, sources]) => sources.map(source => provider + ':' + source)));

export class ApiUsageIntegrityError extends Error {
  constructor() {
    super('API usage ledger integrity conflict.');
    this.name = 'ApiUsageIntegrityError';
  }
}

export function getApiUsageDatabasePath(root = prismStorageRoot()) {
  return path.join(path.resolve(root), '4_local_database', 'api_usage.sqlite');
}

function canonicalInstant(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value)) return false;
  const milliseconds = Date.parse(value);
  return Number.isFinite(milliseconds) && new Date(milliseconds).toISOString() === value;
}

function readOnlyDatabaseState(databasePath) {
  const database = statSync(databasePath, {bigint: true});
  if (!database.isFile()) throw new Error('API usage ledger is not a regular file.');
  for (const suffix of ['-wal', '-shm', '-journal']) {
    try {
      lstatSync(databasePath + suffix);
      throw new Error('API usage ledger has active or uncheckpointed SQLite sidecars.');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  return [database.dev, database.ino, database.mode, database.size,
    database.mtimeNs, database.ctimeNs].join(':');
}

function databaseFor(databasePath) {
  const resolved = path.resolve(databasePath);
  if (databases.has(resolved)) return databases.get(resolved);
  const directory = path.dirname(resolved);
  mkdirSync(directory, {recursive: true, mode: 0o700});
  chmodSync(directory, 0o700);
  const db = new DatabaseSync(resolved);
  db.exec(`
    PRAGMA busy_timeout = 1000;
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = FULL;
    CREATE TABLE IF NOT EXISTS api_usage_attempts (
      attempt_id TEXT PRIMARY KEY,
      provider TEXT NOT NULL,
      started_at TEXT NOT NULL,
      outcome TEXT NOT NULL,
      source TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS api_usage_attempts_started_at
      ON api_usage_attempts(started_at);
    CREATE TABLE IF NOT EXISTS api_usage_coverage (
      provider TEXT NOT NULL,
      source TEXT NOT NULL,
      from_at TEXT NOT NULL,
      through_at TEXT NOT NULL,
      PRIMARY KEY(provider, source, from_at, through_at)
    );
    CREATE INDEX IF NOT EXISTS api_usage_coverage_bounds
      ON api_usage_coverage(from_at, through_at);
  `);
  chmodSync(resolved, 0o600);
  const state = {
    db,
    databasePath: resolved,
    references: 0,
    insertAttempt: db.prepare(`INSERT INTO api_usage_attempts
      (attempt_id, provider, started_at, outcome, source) VALUES (?, ?, ?, ?, ?)`),
    selectAttempt: db.prepare(`SELECT attempt_id AS attemptId, provider, started_at AS startedAt,
      outcome, source FROM api_usage_attempts WHERE attempt_id = ?`),
    updateOutcome: db.prepare('UPDATE api_usage_attempts SET outcome = ? WHERE attempt_id = ?'),
    selectAttempts: db.prepare(`SELECT attempt_id AS attemptId, provider, started_at AS startedAt,
      outcome, source FROM api_usage_attempts WHERE started_at >= ? AND started_at <= ? ORDER BY started_at`),
    insertCoverage: db.prepare(`INSERT OR IGNORE INTO api_usage_coverage
      (provider, source, from_at, through_at) VALUES (?, ?, ?, ?)`),
    selectCoverage: db.prepare(`SELECT provider, source, from_at AS "from", through_at AS "through"
      FROM api_usage_coverage WHERE from_at <= ? AND through_at >= ? ORDER BY provider, source, from_at`),
  };
  databases.set(resolved, state);
  return state;
}

function transaction(db, work) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = work();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch {}
    throw error;
  }
}

function assertCoverageInterval(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
      || Object.keys(value).sort().join(',') !== 'from,provider,source,through'
      || !Object.hasOwn(API_USAGE_SOURCES_BY_PROVIDER, value.provider)
      || !coverageSources.has(value.provider + ':' + value.source)
      || !canonicalInstant(value.from) || !canonicalInstant(value.through)
      || value.from > value.through) {
    throw new TypeError('Invalid API usage coverage interval.');
  }
}

export function createApiUsageLedger({databasePath = getApiUsageDatabasePath()} = {}) {
  const state = databaseFor(databasePath);
  state.references++;
  let closed = false;
  const ensureOpen = () => {
    if (closed) throw new Error('API usage ledger is closed.');
  };

  return Object.freeze({
    databasePath: state.databasePath,
    readOnly: false,

    recordAttempt(attempt) {
      ensureOpen();
      if (!isApiUsageAttempt(attempt)) throw new TypeError('Invalid API usage attempt.');
      return transaction(state.db, () => {
        const previous = state.selectAttempt.get(attempt.attemptId);
        if (!previous) {
          state.insertAttempt.run(attempt.attemptId, attempt.provider, attempt.startedAt,
            attempt.outcome, attempt.source);
          return attempt;
        }
        if (previous.provider !== attempt.provider || previous.startedAt !== attempt.startedAt
            || previous.source !== attempt.source) throw new ApiUsageIntegrityError();
        if (previous.outcome === attempt.outcome || attempt.outcome === 'unresolved') return previous;
        if (previous.outcome === 'unresolved') {
          state.updateOutcome.run(attempt.outcome, attempt.attemptId);
          return {...previous, outcome: attempt.outcome};
        }
        throw new ApiUsageIntegrityError();
      });
    },

    recordVerifiedCoverage(value) {
      ensureOpen();
      assertCoverageInterval(value);
      return state.insertCoverage.run(value.provider, value.source, value.from, value.through).changes > 0;
    },

    readWindow({from, through}) {
      ensureOpen();
      if (!canonicalInstant(from) || !canonicalInstant(through) || from > through) {
        throw new TypeError('Invalid API usage window.');
      }
      return {
        attempts: state.selectAttempts.all(from, through),
        coverage: state.selectCoverage.all(through, from),
      };
    },

    close() {
      if (closed) return;
      closed = true;
      state.references--;
      if (state.references === 0) {
        if (databases.get(state.databasePath) === state) databases.delete(state.databasePath);
        state.db.close();
      }
    },
  });
}

/** Open an existing ledger for reads without creating or initializing it. */
export function createApiUsageReadOnlyLedger({databasePath = getApiUsageDatabasePath()} = {}) {
  const resolved = path.resolve(databasePath);
  const initialState = readOnlyDatabaseState(resolved);
  const immutableUri = pathToFileURL(resolved);
  immutableUri.searchParams.set('immutable', '1');
  const db = new DatabaseSync(immutableUri.href, {readOnly: true});
  const assertStable = () => {
    if (readOnlyDatabaseState(resolved) !== initialState) {
      throw new Error('API usage ledger changed during read.');
    }
  };
  let selectAttempts;
  let selectCoverage;
  try {
    db.exec('PRAGMA query_only = ON');
    selectAttempts = db.prepare(`SELECT attempt_id AS attemptId, provider, started_at AS startedAt,
      outcome, source FROM api_usage_attempts WHERE started_at >= ? AND started_at <= ? ORDER BY started_at`);
    selectCoverage = db.prepare(`SELECT provider, source, from_at AS "from", through_at AS "through"
      FROM api_usage_coverage WHERE from_at <= ? AND through_at >= ? ORDER BY provider, source, from_at`);
    assertStable();
  } catch (error) {
    db.close();
    throw error;
  }
  let closed = false;
  const ensureOpen = () => {
    if (closed) throw new Error('API usage ledger is closed.');
  };

  return Object.freeze({
    databasePath: resolved,
    readOnly: true,

    readWindow({from, through}) {
      ensureOpen();
      if (!canonicalInstant(from) || !canonicalInstant(through) || from > through) {
        throw new TypeError('Invalid API usage window.');
      }
      assertStable();
      const rows = {
        attempts: selectAttempts.all(from, through),
        coverage: selectCoverage.all(through, from),
      };
      assertStable();
      return rows;
    },

    close() {
      if (closed) return;
      closed = true;
      db.close();
    },
  });
}
