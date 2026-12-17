BEGIN IMMEDIATE;
CREATE TABLE db1_config(calendar TEXT, revision TEXT, sandbox TEXT);
CREATE TABLE db1_runs(
 id TEXT PRIMARY KEY, idem TEXT UNIQUE, request TEXT, status TEXT, owner INTEGER,
 expires TEXT, started TEXT, finished TEXT, error TEXT);
CREATE TABLE db1_history(
 id TEXT REFERENCES db1_runs, owner INTEGER, finished TEXT, status TEXT, error TEXT,
 PRIMARY KEY(id,owner));
CREATE TABLE db1_attempts(
 id TEXT REFERENCES db1_runs, owner INTEGER, source TEXT, page INTEGER, attempt INTEGER,
 started TEXT, finished TEXT, status TEXT, error TEXT, counts TEXT, cost TEXT,
 PRIMARY KEY(id,owner,source,page,attempt));
CREATE TABLE db1_responses(
 sha TEXT PRIMARY KEY, payload TEXT);
CREATE TABLE db1_inbox(
 run TEXT REFERENCES db1_runs, source TEXT, page INTEGER, received TEXT,
 items TEXT, more INTEGER, cost INTEGER, PRIMARY KEY(run,source,page));
CREATE TABLE db1_pages(
 run TEXT REFERENCES db1_runs, source TEXT, page INTEGER, received TEXT,
 sha TEXT REFERENCES db1_responses, lookup TEXT, PRIMARY KEY(run,source,page));
CREATE INDEX db1_replay ON db1_pages(lookup,received);
CREATE TABLE db1_budget(
 seq INTEGER PRIMARY KEY, plan TEXT, run TEXT REFERENCES db1_runs, service TEXT,
 reserved_at TEXT, units INTEGER);
CREATE TABLE db1_raw(
 id TEXT PRIMARY KEY, source TEXT, natural_key TEXT, revision TEXT, hash TEXT, body TEXT,
 published TEXT, seen TEXT, available TEXT, origin TEXT,
 UNIQUE(source,natural_key,revision,hash,origin));
CREATE TABLE db1_proofs(
 raw TEXT PRIMARY KEY REFERENCES db1_raw, proof_id TEXT, published_at TEXT, checked TEXT);
CREATE TABLE db1_inputs(
 run TEXT REFERENCES db1_runs, raw TEXT REFERENCES db1_raw, PRIMARY KEY(run,raw));
CREATE TABLE db1_facts(
 id TEXT PRIMARY KEY, raw TEXT REFERENCES db1_raw, scope TEXT, event TEXT, occurred TEXT,
 observation TEXT, category TEXT, detail TEXT, locator TEXT);
CREATE INDEX db1_events ON db1_facts(scope,event);
CREATE TABLE db1_bars(
 id TEXT PRIMARY KEY REFERENCES db1_raw, symbol TEXT, interval TEXT, start TEXT, end TEXT,
 basis TEXT, revision TEXT, ohlcv TEXT, confirmed INTEGER, available TEXT, origin TEXT, written TEXT);
CREATE INDEX db1_prices ON db1_bars(symbol,interval,end,available);
CREATE TABLE db1_sets(
 id TEXT PRIMARY KEY, bar TEXT REFERENCES db1_bars, inputs TEXT, version TEXT,
 indicators TEXT, render TEXT, ready TEXT);
CREATE INDEX db1_series ON db1_sets(bar,ready);
CREATE TABLE db1_validated(
 id TEXT PRIMARY KEY, body TEXT, metrics TEXT, attempt INTEGER, checked TEXT);
CREATE TABLE db1_summaries(
 id TEXT PRIMARY KEY, track TEXT, scope TEXT, day TEXT, cutoff TEXT, ready TEXT, origin TEXT,
 body TEXT, inputs TEXT, versions TEXT, previous TEXT, missing TEXT,
 UNIQUE(track,scope,day,cutoff,origin,inputs,versions));
CREATE INDEX db1_lookup ON db1_summaries(scope,track,day,cutoff,ready);
CREATE TABLE db1_evidence(
 snapshot TEXT REFERENCES db1_summaries, claim TEXT, fact TEXT REFERENCES db1_facts,
 PRIMARY KEY(snapshot,claim,fact));
CREATE TABLE db1_quality(
 seq INTEGER PRIMARY KEY, run TEXT REFERENCES db1_runs, target TEXT, rule TEXT,
 result TEXT, error TEXT, attempt INTEGER, metrics TEXT, at TEXT);
CREATE TABLE db1_migration(kind TEXT, legacy TEXT, result TEXT, hash TEXT, PRIMARY KEY(kind,legacy));
COMMIT;
