import {requestTable} from './supabase_minute_store.mjs';

export const ARCHIVE = 'prism_market_intelligence_archive';
export const MACRO = 'prism_market_intelligence_macro';
export const REPORTS = 'prism_market_intelligence_reports';
export const WATCHLIST = 'prism_market_intelligence_watchlist';

export function marketIntelligenceStore(url, key) {
  return async (table, query, options) => {
    const response = await requestTable(url, key, table, query, options);
    const result = await response.text();
    return result ? JSON.parse(result) : null;
  };
}
