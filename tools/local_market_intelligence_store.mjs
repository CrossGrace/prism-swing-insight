import {createPrismLocalStore} from './prism_local_store.mjs';
import {ARCHIVE, MACRO, REPORTS, WATCHLIST} from './market_intelligence_tables.mjs';

export {ARCHIVE, MACRO, REPORTS, WATCHLIST};

export function marketIntelligenceStore() {
  return createPrismLocalStore();
}
