import assert from 'node:assert/strict';
import {mkdtempSync, readFileSync, rmSync} from 'node:fs';
import path from 'node:path';
import {requestTable, closePrismLocalStores} from './prism_local_store.mjs';

const [source, parent, owner] = process.argv.slice(2);
if (!source || !parent || !owner) throw Error('Usage: node tools/stage_local_export.mjs EXPORT_DIR STAGING_PARENT SOURCE_OWNER');
const tables = {
  prism_market_intelligence_watchlist: ['ticker'],
  prism_market_intelligence_reports: ['ticker', 'report_date'],
  prism_market_intelligence_macro: ['report_date', 'phase', 'captured_at', 'stage'],
  prism_market_intelligence_archive: ['ticker', 'report_date'],
  prism_v3_market_history: ['id'],
  prism_minute_datasets: ['id'],
  prism_simulation_runs: ['id'],
};
const root = mkdtempSync(path.resolve(parent, 'prism-stage-'));
try {
  for (const [table, fields] of Object.entries(tables)) {
    const rows = JSON.parse(readFileSync(path.join(source, table + '.json'), 'utf8'));
    assert.ok(Array.isArray(rows), table + ' must contain a JSON array');
    for (const row of rows) {
      assert.ok(fields.every(field => row[field] != null), table + ' missing key');
      if (table === 'prism_simulation_runs') {
        assert.equal(row.owner_id, owner, 'Export only records for the selected source owner');
        row.owner_id = 'local';
      }
    }
    await requestTable(table, {}, {method: 'POST', body: rows}, {root});
    const saved = await (await requestTable(table, {}, {}, {root})).json();
    const key = row => JSON.stringify(fields.map(field => row[field]));
    const byKey = new Map(saved.map(row => [key(row), row]));
    assert.equal(new Set(rows.map(key)).size, rows.length, table + ' duplicate keys');
    assert.equal(saved.length, rows.length, table + ' row count mismatch');
    for (const row of rows) assert.deepEqual(byKey.get(key(row)), row);
    console.error(table, rows.length);
  }
  closePrismLocalStores();
  console.log(root);
} catch (error) {
  closePrismLocalStores();
  rmSync(root, {recursive: true, force: true});
  throw error;
}
