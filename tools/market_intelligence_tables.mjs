export const ARCHIVE = 'prism_market_intelligence_archive';
export const MACRO = 'prism_market_intelligence_macro';
export const REPORTS = 'prism_market_intelligence_reports';
export const WATCHLIST = 'prism_market_intelligence_watchlist';
export const MI_EVIDENCE = 'prism_mi_source_versions';
export const MI_RECEIPTS = 'prism_mi_source_receipts';
export const MI_CHANGES = 'prism_mi_change_versions';
export const MI_RUNS = 'prism_mi_run_logs';
export const MI_SUMMARIES = 'prism_mi_summary_versions';
export const MI_SNAPSHOTS = 'prism_mi_preopen_snapshots';
export const MI_LOCKS = 'prism_mi_run_locks';
export const MI_READS = 'prism_mi_local_reads';
export const MI_COMPLETIONS = 'prism_mi_local_completions';
export const MI_INTAKE = 'prism_mi_local_intake';

// An adapter which lost its SQLite transaction must not pass captured rows
// through the hosted/legacy path.
export const verifiedRead = Symbol('verified market read');
export function hasCaptureProvenance(row) {
  return Boolean(row.intakeId || row.sourceClass === 'observed' || row.origin === 'direct_capture'
    || row.source === 'observed' || row.observed === true || row.mode === 'observed'
    || row.snapshotId || row.snapshotSha256 || row.packetId || row.packetSha256 || row.runIds
    || row.dispatchAt || row.indicators?.some(item => item?.receiptId)
    || row.sections?.some(section => section.sources?.some(item => item?.receiptId)));
}

// Editorial output must never become part of the sealed 08:00 pair.
export const DAILY_MACRO = 'prism_mi_daily_macro';
export const DAILY_REPORTS = 'prism_mi_daily_reports';
