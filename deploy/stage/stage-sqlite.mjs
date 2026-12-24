// Stage only (node --import): lets the unchanged candidate read a WAL database on a read-only mount.
// The last writer to close removes -wal and -shm. A reader that cannot recreate them gets
// "unable to open database file", although the main file is then complete. Only in that case
// (no -wal) read the main file as it is. Writable opens stay untouched, so they still fail.
import {existsSync} from 'node:fs';
import {registerHooks} from 'node:module';
import {pathToFileURL} from 'node:url';
import {DatabaseSync as Original} from 'node:sqlite';

export * from 'node:sqlite';
export class DatabaseSync extends Original {
  constructor(path,options) {
    super(path,options);
    if(!options?.readOnly || typeof path!=='string' || path.startsWith('file:')) return;
    // SQLite opens the WAL files at the first statement. After it, the files cannot be removed under us.
    try { this.prepare('SELECT 1 FROM sqlite_schema LIMIT 1').all(); }
    catch(error) {
      this.close();
      // 14: read-only mount, 8: folder without write permission.
      if(![8,14].includes(error.errcode&255) || !existsSync(path) || existsSync(path+'-wal')) throw error;
      return new Original(pathToFileURL(path).href+'?mode=ro&immutable=1',options);
    }
  }
}

// Every other module that imports node:sqlite gets this file instead.
registerHooks({resolve:(name,context,next)=>name==='node:sqlite' && context.parentURL!==import.meta.url
  ? {url:import.meta.url,shortCircuit:true} : next(name,context)});
