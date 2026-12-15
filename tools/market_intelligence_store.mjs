import {requestTable} from './supabase_minute_store.mjs';
import {ARCHIVE, MACRO, REPORTS, WATCHLIST} from './market_intelligence_tables.mjs';

export {ARCHIVE, MACRO, REPORTS, WATCHLIST};

export function marketIntelligenceStore(url, key) {
  return async (table, query, options) => {
    // Hosted legacy reports only have collected_at.
    if (table === REPORTS && query?.select) {
      const fields = query.select.split(',').filter(key => !['available_at', 'sourceClass', 'intakeId'].includes(key));
      query = {...query, select: fields.join(',')};
    }
    const response = await requestTable(url, key, table, query, options);
    const result = await response.text();
    return result ? JSON.parse(result) : null;
  };
}
