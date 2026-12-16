import {storageHome} from './local_storage_paths.mjs';
import {chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {homedir, tmpdir} from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';

const DEFAULT_TABLE_KEYS = {
  prism_mi_run_locks: ['lock_key'],
  prism_market_intelligence_archive: ['ticker', 'report_date'],
  prism_market_intelligence_macro: ['ticker', 'report_date', 'phase', 'stage'],
  prism_market_intelligence_reports: ['ticker', 'report_date'],
  prism_market_intelligence_watchlist: ['ticker'],
  prism_agent_daily_decisions: ['ticker', 'version', 'mode', 'target_date'],
  prism_agent_order_plans: ['ticker', 'version', 'mode', 'target_date'],
  prism_agent_policy_reviews: ['ticker', 'version', 'review_date'],
  prism_minute_datasets: ['id'],
  prism_simulation_runs: ['id'],
  prism_v3_market_history: ['id'],
};

const RESERVED_QUERY_KEYS = new Set(['select', 'order', 'limit', 'offset', 'on_conflict', 'and', 'or']);
const dbByPath = new Map();

export function prismStorageRoot(env = process.env) {
  if (env.PRISM_STORAGE_ROOT != null) return storageHome(env.PRISM_STORAGE_ROOT, env.PRISM_LOCAL_RELEASE_HOME);
  return existsSync('/workspace/scratch')
      ? path.join('/workspace/scratch', 'prism')
      : path.join(homedir(), '.local', 'share', 'prism');
}

function databaseFor(root = prismStorageRoot()) {
  const dbPath = path.join(storageHome(root), '4_local_database', 'prism.sqlite');
  if (dbByPath.has(dbPath)) return dbByPath.get(dbPath);
  const directory = path.dirname(dbPath);
  mkdirSync(directory, {recursive: true, mode: 0o700});
  chmodSync(directory, 0o700);
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA busy_timeout = 5000;
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = FULL;
    CREATE TABLE IF NOT EXISTS prism_records (
      table_name TEXT NOT NULL,
      record_key TEXT NOT NULL,
      value_json TEXT NOT NULL,
      PRIMARY KEY (table_name, record_key)
    );
    CREATE INDEX IF NOT EXISTS prism_records_table ON prism_records(table_name);
  `);
  const seed = db.prepare(`INSERT OR IGNORE INTO prism_records(table_name, record_key, value_json)
    VALUES('prism_market_intelligence_watchlist', ?, ?)`);
  seed.run(JSON.stringify(['010060']), JSON.stringify({ticker: '010060', enabled: true}));
  seed.run(JSON.stringify(['010120']), JSON.stringify({ticker: '010120', enabled: false}));
  chmodSync(dbPath, 0o600);
  const state = {db, dbPath};
  dbByPath.set(dbPath, state);
  return state;
}

function recordResponse(rows, {status = 200, headers = {}} = {}) {
  const payload = JSON.stringify(rows);
  return new Response(payload, {status, headers: {'content-type': 'application/json; charset=utf-8', ...headers}});
}

function queryObject(query = {}) {
  if (query instanceof URLSearchParams) return Object.fromEntries(query.entries());
  if (Array.isArray(query)) return Object.fromEntries(query);
  return query && typeof query === 'object' ? query : {};
}

function parseBody(body) {
  if (body == null) return [];
  const value = typeof body === 'string' ? JSON.parse(body) : body;
  return Array.isArray(value) ? value : [value];
}

function splitTopLevel(value, delimiter = ',') {
  const parts = [];
  let depth = 0, quoted = false, start = 0;
  for (let i = 0; i < value.length; i++) {
    const char = value[i];
    if (char === '"' && value[i - 1] !== '\\') quoted = !quoted;
    if (quoted) continue;
    if (char === '(') depth++;
    else if (char === ')') depth--;
    else if (char === delimiter && depth === 0) {
      parts.push(value.slice(start, i).trim());
      start = i + 1;
    }
  }
  if (start < value.length || !parts.length) parts.push(value.slice(start).trim());
  return parts.filter(Boolean);
}

function unquote(value) {
  const trimmed = value.trim();
  return trimmed.startsWith('"') && trimmed.endsWith('"')
    ? trimmed.slice(1, -1).replaceAll('\\"', '"') : trimmed;
}

function scalar(row, field) {
  return field.split('.').reduce((value, part) => value?.[part], row);
}

function compareValues(left, right) {
  if (left == null || right == null) return left === right ? 0 : left == null ? -1 : 1;
  if (typeof left === 'number' && typeof right === 'number') return left - right;
  return String(left).localeCompare(String(right), 'en', {numeric: true});
}

function matchFilter(row, expression) {
  let text = expression.trim();
  while (text.startsWith('(') && text.endsWith(')')) text = text.slice(1, -1).trim();
  const pieces = splitTopLevel(text, '.');
  if (pieces.length < 2) return false;
  const field = pieces.shift();
  const value = scalar(row, field);
  let operator = pieces.shift();
  let operand = pieces.join('.');
  if (operator === 'not') {
    if (operand === 'is.null') return value !== null && value !== undefined;
    if (operand === 'is.true') return value !== true;
    if (operand === 'is.false') return value !== false;
    const nested = matchFilter(row, field + '.' + operand);
    return !nested;
  }
  if (operator === 'is') {
    const expected = operand === 'null' ? null : operand === 'true';
    return expected === null ? value === null || value === undefined : value === expected;
  }
  if (operator === 'in') {
    const members = operand.startsWith('(') && operand.endsWith(')')
      ? splitTopLevel(operand.slice(1, -1)).map(unquote) : [unquote(operand)];
    return members.some(member => String(value) === member);
  }
  operand = unquote(operand);
  if (operator === 'eq') return String(value) === operand;
  if (operator === 'neq') return String(value) !== operand;
  if (operator === 'gt') return compareValues(value, operand) > 0;
  if (operator === 'gte') return compareValues(value, operand) >= 0;
  if (operator === 'lt') return compareValues(value, operand) < 0;
  if (operator === 'lte') return compareValues(value, operand) <= 0;
  if (operator === 'like' || operator === 'ilike') {
    const pattern = operand.replace(/[.+^${}()|[\]\\]/g, '\\$&').replaceAll('%', '.*').replaceAll('_', '.');
    const flags = operator === 'ilike' ? 'i' : '';
    return new RegExp('^' + pattern + '$', flags).test(String(value ?? ''));
  }
  return false;
}

function matchBoolean(row, expression) {
  let text = expression.trim();
  const boolean = text.match(/^(and|or)\((.*)\)$/s);
  if (!boolean) return matchFilter(row, text);
  const entries = splitTopLevel(boolean[2]);
  return boolean[1] === 'and' ? entries.every(entry => matchBoolean(row, entry))
    : entries.some(entry => matchBoolean(row, entry));
}

function matches(row, query) {
  for (const [key, raw] of Object.entries(query)) {
    if (raw == null || RESERVED_QUERY_KEYS.has(key)) continue;
    const values = Array.isArray(raw) ? raw : [raw];
    if (!values.every(value => matchFilter(row, key + '.' + value))) return false;
  }
  if (typeof query.and === 'string') {
    if (!matchBoolean(row, 'and(' + query.and.trim().replace(/^\(|\)$/g, '') + ')')) return false;
  }
  if (typeof query.or === 'string') {
    if (!matchBoolean(row, 'or(' + query.or.trim().replace(/^\(|\)$/g, '') + ')')) return false;
  }
  return true;
}

function project(row, select) {
  if (!select || select === '*') return row;
  return Object.fromEntries(select.split(',').map(field => field.trim()).filter(Boolean)
    .map(field => [field, scalar(row, field)]).filter(([, value]) => value !== undefined));
}

function selectRows(db, table, query, visible) {
  let rows = db.prepare('SELECT record_key, value_json FROM prism_records WHERE table_name = ?')
    .all(table).map(item => ({recordKey: item.record_key, row: JSON.parse(item.value_json)}))
    .filter(item => matches(item.row, query) && (!visible || visible(table, item.row)));
  if (query.order) {
    const ordering = String(query.order).split(',').map(entry => {
      const [field, direction = 'asc'] = entry.trim().split('.');
      return {field, descending: direction.toLowerCase() === 'desc'};
    });
    rows.sort((a, b) => {
      for (const {field, descending} of ordering) {
        const order = compareValues(scalar(a.row, field), scalar(b.row, field));
        if (order) return descending ? -order : order;
      }
      return 0;
    });
  }
  const offset = Math.max(0, Number.parseInt(query.offset, 10) || 0);
  const limit = Number.parseInt(query.limit, 10);
  rows = rows.slice(offset, Number.isSafeInteger(limit) && limit >= 0 ? offset + limit : undefined);
  return rows.map(item => ({...item, row: project(item.row, query.select)}));
}

function stableKey(table, row, conflict) {
  const fields = conflict ? conflict.split(',').map(field => field.trim()).filter(Boolean)
    : (DEFAULT_TABLE_KEYS[table] ?? ['id']);
  const keyParts = fields.map(field => row[field]);
  if (!conflict && keyParts.some(value => value == null)) {
    if (row.id != null) return String(row.id);
    throw new Error('Local record requires a stable key for table ' + table + '.');
  }
  return JSON.stringify(keyParts);
}

function ensureTable(table) {
  if (!/^[a-z][a-z0-9_]{0,63}$/i.test(table)) throw new Error('Invalid local table name.');
}

export async function requestTable(table, query = {}, options = {}, {root = prismStorageRoot(), visible} = {}) {
  ensureTable(table);
  const params = queryObject(query);
  const {db} = databaseFor(root);
  const method = options.method ?? 'GET';
  if (method === 'GET') return recordResponse(selectRows(db, table, params, visible).map(item => item.row));
  if (method === 'POST') {
    const body = parseBody(options.body);
    const inserted = [];
    const conflictFields = params.on_conflict;
    const ignoreDuplicates = String(options.prefer ?? '').includes('resolution=ignore-duplicates')
      || table === 'prism_simulation_runs';
    db.exec('BEGIN IMMEDIATE');
    try {
      const find = db.prepare('SELECT record_key FROM prism_records WHERE table_name = ? AND record_key = ?');
      const put = db.prepare(`INSERT INTO prism_records(table_name, record_key, value_json)
        VALUES(?, ?, ?) ON CONFLICT(table_name, record_key) DO UPDATE SET value_json = excluded.value_json`);
      for (const row of body) {
        if (!row || typeof row !== 'object' || Array.isArray(row)) throw new Error('Local rows must be objects.');
        const key = stableKey(table, row, conflictFields);
        if (ignoreDuplicates && find.get(table, key)) continue;
        const storedRow = table === 'prism_simulation_runs' && row.created_at == null
          ? {...row, created_at: new Date().toISOString()} : row;
        put.run(table, key, JSON.stringify(storedRow));
        inserted.push(storedRow);
      }
      options.beforeCommit?.();
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    const returnsRows = String(options.prefer ?? '').includes('return=representation');
    return recordResponse(returnsRows ? inserted : [], {status: 201});
  }
  if (method === 'PATCH') {
    const patch = typeof options.body === 'string' ? JSON.parse(options.body) : options.body;
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new Error('Local patch must be an object.');
    const updated = [];
    db.exec('BEGIN IMMEDIATE');
    try {
      const rows = selectRows(db, table, {...params, select: '*'});
      const put = db.prepare('UPDATE prism_records SET value_json = ? WHERE table_name = ? AND record_key = ?');
      for (const item of rows) {
        const row = {...item.row, ...patch};
        put.run(JSON.stringify(row), table, item.recordKey);
        updated.push(row);
      }
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    const returnsRows = String(options.prefer ?? '').includes('return=representation');
    return recordResponse(returnsRows ? updated.map(row => project(row, params.select)) : []);
  }
  if (method === 'DELETE') {
    const deleted = [];
    db.exec('BEGIN IMMEDIATE');
    try {
      const rows = selectRows(db, table, params);
      const remove = db.prepare('DELETE FROM prism_records WHERE table_name = ? AND record_key = ?');
      for (const item of rows) {
        remove.run(table, item.recordKey);
        deleted.push(item.row);
      }
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    const returnsRows = String(options.prefer ?? '').includes('return=representation');
    return recordResponse(returnsRows ? deleted.map(row => project(row, params.select)) : []);
  }
  throw new Error('Unsupported local store method ' + method + '.');
}

export function requestDatasets(query = {}, options = {}, storeOptions) {
  return requestTable('prism_minute_datasets', query, options, storeOptions);
}

function copyDatabaseSnapshot(dbPath, destination) {
  const sources = [dbPath, dbPath + '-wal', dbPath + '-journal'];
  const read = file => {
    try { return readFileSync(file); }
    catch (error) {
      if (error?.code === 'ENOENT') return null;
      throw error;
    }
  };
  const same = (left, right) => left === null ? right === null
    : right !== null && left.equals(right);
  for (let attempt = 0; attempt < 3; attempt++) {
    const snapshot = sources.map(read);
    if (snapshot[0] === null) return false;
    for (let index = 0; index < sources.length; index++) {
      const target = destination + (index === 0 ? '' : sources[index].slice(dbPath.length));
      if (snapshot[index] === null) {
        try { rmSync(target); } catch (error) { if (error?.code !== 'ENOENT') throw error; }
      } else {
        writeFileSync(target, snapshot[index], {mode: 0o600});
      }
    }
    const current = sources.map(read);
    if (snapshot.every((value, index) => same(value, current[index]))) return true;
  }
  throw new Error('Local database changed while taking a read snapshot.');
}

// Unlike databaseFor, a GUI read must never bootstrap or seed a missing store.
export async function readDashboardSnapshot(operation, root = prismStorageRoot()) {
  const db = new DatabaseSync(path.join(storageHome(root), '4_local_database', 'prism.sqlite'), {readOnly: true});
  try {
    db.exec('PRAGMA query_only = ON; BEGIN');
    const read = (table, query = {}, visible) =>
      selectRows(db, table, query, visible).map(item => item.row);
    return await operation(db, read);
  } finally {
    db.close();
  }
}

export function createPrismLocalReadStore({root = prismStorageRoot()} = {}) {
  const dbPath = path.join(storageHome(root), '4_local_database', 'prism.sqlite');
  const localRead = async operation => {
    if (!existsSync(dbPath)) return operation(() => []);
    const snapshotDirectory = mkdtempSync(path.join(tmpdir(), 'prism-local-read-'));
    const snapshotPath = path.join(snapshotDirectory, 'prism.sqlite');
    let db;
    try {
      if (!copyDatabaseSnapshot(dbPath, snapshotPath)) return operation(() => []);
      db = new DatabaseSync(snapshotPath, {readOnly: true});
      const schema = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'prism_records'").get();
      if (!schema) return operation(() => []);
      return await operation((table, query = {}, visible) => {
        ensureTable(table);
        return selectRows(db, table, queryObject(query), visible).map(item => item.row);
      });
    } finally {
      db?.close();
      rmSync(snapshotDirectory, {recursive: true, force: true});
    }
  };
  const store = (table, query) => localRead(read => read(table, query));
  return Object.assign(store, {localRead});
}

export function createPrismLocalStore({root = prismStorageRoot(), visible} = {}) {
  const store = async (table, query, options) => {
    const response = await requestTable(table, query, options, {root, visible});
    const text = await response.text();
    return text ? JSON.parse(text) : [];
  };
  store.localRead = operation => localRecordTransaction(root, ({read}) =>
    operation(!visible ? read : (table, query = {}, filter) => read(table, query, (name, row) =>
      (!visible || visible(name, row)) && (!filter || filter(name, row)))), {readOnly: true});
  return store;
}

export function closePrismLocalStores() {
  for (const {db} of dbByPath.values()) db.close();
  dbByPath.clear();
}

// A private connection keeps unrelated requests out of the transaction while
// local, promise-based evidence readers run. Never do provider I/O here.
export async function localRecordTransaction(root, operation, {readOnly = false, beforeCommit} = {}) {
  const db = new DatabaseSync(databaseFor(root).dbPath, {readOnly});
  try {
    db.exec('PRAGMA busy_timeout = 5000; PRAGMA synchronous = FULL; ' + (readOnly ? 'BEGIN' : 'BEGIN IMMEDIATE'));
    const find = db.prepare('SELECT value_json FROM prism_records WHERE table_name = ? AND record_key = ?');
    const insert = db.prepare('INSERT INTO prism_records VALUES (?, ?, ?)');
    const update = db.prepare('UPDATE prism_records SET value_json = ? WHERE table_name = ? AND record_key = ?');
    const pending = operation({
      read(table, query = {}, visible) {
        if (!visible && query.id?.startsWith('eq.') && Object.keys(query).every(key => ['id', 'limit'].includes(key))) {
          const hit = find.get(table, JSON.stringify([query.id.slice(3)]));
          return hit ? [JSON.parse(hit.value_json)] : [];
        }
        return selectRows(db, table, query, visible).map(item => item.row);
      },
      insert(table, row) {
        insert.run(table, stableKey(table, row), JSON.stringify(row));
      },
      update(table, row) {
        if (update.run(JSON.stringify(row), table, stableKey(table, row)).changes !== 1)
          throw new Error('local_record_missing');
      },
    });
    const result = pending instanceof Promise ? await pending : pending;
    beforeCommit?.();
    db.exec('COMMIT');
    return result;
  } finally {
    if (db.isTransaction) db.exec('ROLLBACK');
    db.close();
  }
}
