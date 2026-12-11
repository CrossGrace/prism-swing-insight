import {requestTable} from './prism_local_store.mjs';
import {ARCHIVE, MACRO, REPORTS, WATCHLIST} from './market_intelligence_tables.mjs';

export {ARCHIVE, MACRO, REPORTS, WATCHLIST};

export function marketIntelligenceStore() {
  return async (table, query, options) => {
    const response = await requestTable(table, query, options);
    const result = await response.text();
    return result ? JSON.parse(result) : [];
  };
}
