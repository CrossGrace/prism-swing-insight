import {readFileSync, statSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {calendarVersion, sessions, closures, bounds} from './krx_sessions_2026.mjs';
import {createPrismLocalReadStore} from './prism_local_store.mjs';
import {verifiedMarketStore} from './local_market_intelligence_intake.mjs';
import {MACRO, REPORTS, DAILY_MACRO, DAILY_REPORTS, MI_RUNS,
  MI_INTAKE, ARCHIVE} from './market_intelligence_tables.mjs';
import {INDICATORS} from './collect_market_intelligence_macro.mjs';
import {validLocalClose} from './collect_market_intelligence_closes.mjs';
import {intradayIndicatorIds} from './collect_market_intelligence_slot.mjs';
import {dailyCoverage} from './local_mi_daily.mjs';
import {hourlyCoverage} from './local_mi_hourly.mjs';
import {storageHome} from './local_storage_paths.mjs';

const [root, minuteFile] = process.argv.slice(2);
const file = join(storageHome(root), '4_local_database/prism.sqlite');
if (!statSync(file).isFile()) throw Error('database_required');
const db = new DatabaseSync(file, {readOnly: true});
const now = Date.now();
const asOf = new Date(now + 32400000).toISOString().replace('Z','+09:00');
const hash = data => createHash('sha256').update(data).digest('hex');
const rows = () => db.prepare('SELECT table_name, count(*) AS n FROM prism_records GROUP BY table_name ORDER BY table_name').all();
const inventory = rows();
const version = db.prepare('PRAGMA data_version').get().data_version;
if (db.prepare('pragma quick_check').get().quick_check !== 'ok') throw Error('invalid_database');
const minuteData = readFileSync(minuteFile);
const archive = JSON.parse(minuteData);
if (archive.ticker !== '010060' || archive.version !== 1) throw Error('wrong_manifest');
const dates = archive.sessions.map(([date]) => date);
const freeze = sessions.filter(date => date <= '2026-12-14');
const csat = archive.sessions.find(([date]) => date === '2026-11-19')?.[1] ?? [];
const independent = {sha256:hash(minuteData), count:dates.length, unique:new Set(dates).size,
  missing:freeze.filter(date => !dates.includes(date)), extra:dates.filter(date => !freeze.includes(date)),
  csat:{first:csat[0]?.[0],last:csat.at(-1)?.[0],bars:csat.length},
  use:'dates only, not production or Agentic evidence'};
const statuses = ['complete','partial','missing','restored','pending','open','conditional'];
const scopes = {};
// Bounded to this audit. NYSE Thanksgiving is the only full closure in range.
function priorUS(date) {
  let ms = Date.parse(date);
  do { ms -= 86400000; }
  while ([0,6].includes(new Date(ms).getUTCDay()) || ms === Date.parse('2026-11-26'));
  return new Date(ms).toISOString().slice(0,10);
}
const time = (date, minute) => Date.parse(date+'T00:00:00+09:00') + minute*60000;
function mark(scope, date, start, end, result) {
  const group = scopes[scope] ??= Object.fromEntries(statuses.map(key => [key, []]));
  const status = now < time(date,start) ? 'pending'
    : result === 'missing' && now < time(date,end) ? 'open' : result;
  group[status].push(date);
}
const source = createPrismLocalReadStore({root});
await source.localRead(async read => {
  const visible = await verifiedMarketStore(read, now);
  for (const date of sessions) {
    const marketDate = priorUS(date);
    for (const series of ['NASDAQ','SOLAR_DAILY']) {
      const id = 'MI-close:'+series+':'+marketDate;
      const [record] = read('prism_v3_market_history',{id:'eq.'+id});
      const row = record?.payload;
      const confirmed = validLocalClose(record,series,marketDate,Math.min(now,time(date,565)));
      mark('close.'+series,date,530,565,confirmed?'complete':row?.historicalOnly?'restored':record?'partial':'missing');
    }
    const q = {report_date:'eq.'+date};
    const tq = {...q,ticker:'eq.010060'};
    const restored = {macro:read(MACRO,{...q,phase:'eq.reconstructed'}).length,
      oci:read(ARCHIVE,tq).length};
    const intake = read(MI_INTAKE,{date:'eq.'+date});
    const runs = read(MI_RUNS,tq);
    const onDay = (value, start, end) => Date.parse(value) >= time(date,start)
      && Date.parse(value) < time(date,end) && Date.parse(value) <= now;
    for (const [scope,table,daily] of [['macro',MACRO,DAILY_MACRO],['oci',REPORTS,DAILY_REPORTS]]) {
      const filter = scope === 'macro' ? q : tq;
      const verified = visible(table,filter);
      const sealed = verified.find(row => row.intakeId && row.sourceClass === 'observed'
        && onDay(row.available_at,480,530));
      const attempted = intake.some(row => row.status !== 'missed_slot') || runs.some(row => row.scheduled_slot_kst === 8);
      mark(scope+'.08',date,480,530,sealed ? 'complete' : attempted ? 'partial' : 'missing');
      const items = [...verified.filter(row => !row.intakeId), ...read(daily,filter)];
      const session = {date,usSession:marketDate,marketOpen:date+'T09:00:00+09:00'};
      const covered = new Set();
      for (const [phase,start,end] of [['preopen',530,540],['late',550,565]]) {
        const rows = items.filter(row => row.phase === phase);
        // The collector can reuse earlier work without claiming another observed window.
        const valid = dailyCoverage(rows,session,Math.min(now,time(date,end)-1),
          phase === 'late',scope === 'macro',time(date,start));
        const result = {};
        if (scope === 'macro') {
          result.indicators = valid[0].indicators.filter(item => item.status === 'current').length === Object.keys(INDICATORS).length;
          result.executive = !!valid[0].executive_summary;
          result.macro = result.indicators && result.executive;
        } else result.oci = valid.length > 0;
        for (const [part,found] of Object.entries(result)) {
          mark(part+'.'+phase,date,start,end,found?'complete':covered.has(part)?'conditional':rows.length?'partial':'missing');
          if (found) covered.add(part);
        }
      }
      if (restored[scope]) mark(scope+'.archive',date,0,0,'restored');
    }
    for (let h=9;h<=17;h++) {
      const start=h*60;
      const group=runs.filter(row=>row.scheduled_slot_kst===h);
      const ids = h>=16 ? Object.keys(INDICATORS) : intradayIndicatorIds;
      const {official,search,saved,skipped} = hourlyCoverage(read,group,time(date,start),Math.min(now,time(date,start+15)),ids);
      for (const [name,found] of [['official_sources',official],['perplexity_search',search]]) {
        mark(name+'.'+h,date,start,start+15,found?'complete':group.some(r=>r.source===name)?'partial':'missing');
      }
      const attempted = group.some(r => r.source === 'luna_summary' && r.status !== 'skipped_source_failure');
      mark('summary.'+h,date,start,start+15,saved?'complete':skipped?'conditional'
        :attempted?'partial':h<16 && !(official && search)?'conditional':'missing');
    }
  }
});
if (version !== db.prepare('PRAGMA data_version').get().data_version || JSON.stringify(inventory)!==JSON.stringify(rows()))
  throw Error('concurrent_change');
db.close();
const counts = Object.fromEntries(Object.entries(scopes).map(([name,group]) =>
  [name,Object.fromEntries(statuses.map(key=>[key,group[key].length]))]));
const calendarSources = [
  'https://kind.krx.co.kr/external/dst/notice/11637/%5B%ED%95%9C%EA%B5%AD%EA%B1%B0%EB%9E%98%EC%86%8C%5D%202026%EB%85%84%20%EC%98%AC%EB%B9%BC%EB%AF%B8%EA%B3%B5%EC%8B%9C%20%EC%95%88%EB%82%B4.pdf',
  'https://kind.krx.co.kr/external/2026/11/05/000141/20261105000216/99303.htm',
  'https://www.nyse.com/trade/hours-calendars'];
console.log(JSON.stringify({asOf, calendarVersion, calendarSources, closures, sessions, csat:bounds('2026-11-19'),
  policies:{clock:'Asia/Seoul',daily:'08:50 primary, 09:10 retry only when needed',hourly:'09-17 proposed local schedule, production enablement unknown',
    summary:'09-15 conditional on material changes, 16-17 required',open:'in progress; do not schedule a duplicate',
    missing:'No qualifying local record. Restoration candidates only; do not replay as observed.'},
  database:file, quickCheck:'ok',
  binding:'configured 8283 storage, live process unverified', servingSha:null, inventory,
  freeze:{dates:freeze,independent,agentic:'UNVERIFIED',net:null,
    reason:'Minute manifest is not an observed decision ledger. No verified ON series supplied.'}, counts,scopes},null,2)
  .replace(/\[\n(?: +"\d{4}-\d{2}-\d{2}",?\n)+ +\]/g, value=>JSON.stringify(JSON.parse(value))));
