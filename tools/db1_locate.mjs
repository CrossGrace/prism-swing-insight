// Where a store lives. Same rule as mi_service/locate.py: while prism-agent-db1/unified.json exists
// next to the old store folders, the paths listed in it lead to DB1.
import {readFileSync} from 'node:fs';
import {dirname,join,relative,resolve} from 'node:path';

export function setting(path) {
  let base=dirname(resolve(path));
  for(;;) {
    let raw=null;
    try { raw=readFileSync(join(base,'prism-agent-db1/unified.json'),'utf8'); }
    catch(error) { if(!['ENOENT','ENOTDIR'].includes(error.code)) throw error; }
    if(raw!==null) {
      const value=JSON.parse(raw), stores=Object.entries(value.stores);
      if(value.version!==1 || !stores.length || stores.flat().some(part=>
        typeof part!=='string' || !part || part.startsWith('/') || part.split('/').includes('..')))
        throw Error('INVALID_DB1_SETTING');
      return {base,value};
    }
    if(dirname(base)===base) return null;
    base=dirname(base);
  }
}

export function locate(path) {
  const found=setting(path);
  if(!found) return path;
  const name=relative(found.base,resolve(path));
  for(const [old,next] of Object.entries(found.value.stores))
    if(name===old || name.startsWith(old+'/')) return join(found.base,'prism-agent-db1',next+name.slice(old.length));
  return path;
}

// ORDER BY of the receipts of one bar. The small form (mi_service/dbv1/compact.sql) has no rowid
// and allows only one receipt per bar and time.
export function newest(db) {
  return db.prepare("SELECT 1 FROM sqlite_schema WHERE type='view' AND name='db1_bars'").get()
    ? 'available DESC' : 'available DESC,rowid DESC';
}

// {code: name} of the dashboard's symbols. `path` is the watchlist's symbols.json, `read` loads it when DB1 is not in use.
export async function symbols(path,read) {
  const found=setting(path);
  if(!found) return read();
  const {symbols:rows}=JSON.parse(readFileSync(join(found.base,'prism-agent-db1/registry.json'),'utf8'));
  return Object.fromEntries(Object.entries(rows).filter(([,row])=>row.role==='watch').map(([code,row])=>[code,row.name]));
}

// [{ticker,name,left}] of the stocks taken off the watchlist, with the day. Their records stay readable.
export function leftSymbols(path) {
  const found=setting(path);
  if(!found) return [];
  const {symbols:rows}=JSON.parse(readFileSync(join(found.base,'prism-agent-db1/registry.json'),'utf8'));
  return Object.entries(rows).filter(([,row])=>row.role==='left').map(([ticker,{name,left}])=>({ticker,name,left}));
}
