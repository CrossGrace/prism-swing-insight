-- The small form of db1_raw, db1_bars and db1_sets for stores that hold only 'receipt' bars.
-- Every fact is stored once. The three old names stay as views with the same columns and the same bytes,
-- and an INSERT into them keeps working. Each INSERT reads its row back and fails if one byte differs.
-- Rows are never changed or removed through these names.
-- The statements that made the large form. tools.db1 expand runs them again.
CREATE TABLE large_schema(n INTEGER PRIMARY KEY, name TEXT NOT NULL, sql TEXT NOT NULL) STRICT;
CREATE TABLE times(n INTEGER PRIMARY KEY, at TEXT NOT NULL UNIQUE) STRICT;
CREATE TABLE bar_rows(
 n INTEGER PRIMARY KEY,           -- the rowid of the row in the large form
 symbol TEXT NOT NULL, interval TEXT NOT NULL, end TEXT NOT NULL,
 start TEXT,                      -- NULL: one minute before end
 seen INTEGER NOT NULL REFERENCES times, written INTEGER REFERENCES times, confirmed INTEGER,
 open INTEGER, high INTEGER, low INTEGER, close INTEGER, volume INTEGER,
 body ANY NOT NULL,               -- the source record: 0 whole numbers, 1 numbers with .0, else its own text
 ohlcv TEXT,                      -- NULL: written from the five numbers when confirmed
 id TEXT NOT NULL UNIQUE, revision BLOB NOT NULL, hash BLOB NOT NULL) STRICT;
CREATE UNIQUE INDEX bar_ends ON bar_rows(symbol,interval,end,seen);
CREATE TABLE set_rows(
 n INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, bar INTEGER NOT NULL REFERENCES bar_rows,
 inputs TEXT NOT NULL,            -- [[first n, how many], ...] of bar_rows
 version TEXT, indicators TEXT, render TEXT, ready INTEGER NOT NULL REFERENCES times) STRICT;

CREATE VIEW db1_raw AS SELECT b.id AS id,'kis' AS source,
 '["'||b.symbol||'","'||b.interval||'","'||coalesce(b.start,strftime('%Y-%m-%dT%H:%M:%S',b.end,'-60 seconds')||'.000000+00:00')||
  '","'||b.end||'","unadjusted"]' AS natural_key,
 lower(hex(b.revision)) AS revision,lower(hex(b.hash)) AS hash,
 CASE b.body
  WHEN 0 THEN '["'||strftime('%H%M%S',b.end,'+32340 seconds')||'",'||b.open||','||b.high||','||b.low||','||b.close||','||b.volume||']'
  WHEN 1 THEN '["'||strftime('%H%M%S',b.end,'+32340 seconds')||'",'||b.open||'.0,'||b.high||'.0,'||b.low||'.0,'||b.close||'.0,'||b.volume||'.0]'
  ELSE b.body END AS body,
 NULL AS published,(SELECT at FROM times WHERE n=b.seen) AS seen,(SELECT at FROM times WHERE n=b.seen) AS available,
 'receipt' AS origin FROM bar_rows b;      -- One table: SQLite looks up single rows of it behind a LEFT JOIN.

-- A bar with its source record. Saves the readers that need both the join of the two old names.
CREATE VIEW db1_received AS SELECT b.id AS id,b.symbol AS symbol,b.interval AS interval,
 coalesce(b.start,strftime('%Y-%m-%dT%H:%M:%S',b.end,'-60 seconds')||'.000000+00:00') AS start,b.end AS end,
 'unadjusted' AS basis,lower(hex(b.revision)) AS revision,
 coalesce(b.ohlcv,CASE WHEN b.confirmed THEN '{"close":"'||b.close||'","high":"'||b.high||'","low":"'||b.low||
  '","open":"'||b.open||'","volume":"'||b.volume||'"}' END) AS ohlcv,
 b.confirmed AS confirmed,s.at AS available,'receipt' AS origin,w.at AS written,
 b.n AS seq,s.at AS seen,NULL AS published,'kis' AS source,'receipt' AS raw_origin,s.at AS raw_available
 FROM bar_rows b CROSS JOIN times s ON s.n=b.seen CROSS JOIN times w ON w.n=b.written;

CREATE VIEW db1_bars AS SELECT id,symbol,interval,start,end,basis,revision,ohlcv,confirmed,available,origin,written
 FROM db1_received;

CREATE VIEW db1_sets AS SELECT s.id AS id,(SELECT b.id FROM bar_rows b WHERE b.n=s.bar) AS bar,
 (SELECT json_group_array(id) FROM (SELECT b.id FROM json_each(s.inputs) j JOIN bar_rows b
   ON b.n BETWEEN j.value->>0 AND (j.value->>0)+(j.value->>1)-1 ORDER BY j.key,b.n)) AS inputs,
 s.version AS version,s.indicators AS indicators,s.render AS render,(SELECT at FROM times WHERE n=s.ready) AS ready
 FROM set_rows s;

CREATE TRIGGER db1_raw_insert INSTEAD OF INSERT ON db1_raw BEGIN
 INSERT INTO times(at) SELECT NEW.seen WHERE NOT EXISTS (SELECT 1 FROM times WHERE at=NEW.seen);
 INSERT INTO bar_rows(symbol,interval,start,end,seen,open,high,low,close,volume,body,id,revision,hash)
  SELECT k->>0,k->>1,CASE WHEN k->>2=strftime('%Y-%m-%dT%H:%M:%S',k->>3,'-60 seconds')||'.000000+00:00' THEN NULL ELSE k->>2 END,k->>3,
   (SELECT n FROM times WHERE at=NEW.seen),CAST(r->>1 AS INTEGER),CAST(r->>2 AS INTEGER),CAST(r->>3 AS INTEGER),
   CAST(r->>4 AS INTEGER),CAST(r->>5 AS INTEGER),CASE WHEN r IS NULL THEN NEW.body ELSE typeof(r->>1)='real' END,
   NEW.id,unhex(NEW.revision),unhex(NEW.hash)
  FROM (SELECT NEW.natural_key AS k,CASE WHEN json_type(NEW.body)='array' THEN NEW.body END AS r);
 UPDATE bar_rows SET body=NEW.body,open=NULL,high=NULL,low=NULL,close=NULL,volume=NULL
  WHERE id=NEW.id AND (SELECT body FROM db1_raw WHERE id=NEW.id) IS NOT NEW.body;
 SELECT RAISE(ABORT,'DB1_FORM') WHERE NOT EXISTS (SELECT 1 FROM db1_raw r WHERE r.id=NEW.id AND r.source=NEW.source
  AND r.natural_key=NEW.natural_key AND r.revision=NEW.revision AND r.hash=NEW.hash AND r.body=NEW.body
  AND NEW.published IS NULL AND r.seen=NEW.seen AND r.available=NEW.available AND r.origin=NEW.origin);
END;

CREATE TRIGGER db1_bars_insert INSTEAD OF INSERT ON db1_bars BEGIN
 SELECT RAISE(ABORT,'DB1_FORM') WHERE NOT EXISTS (SELECT 1 FROM bar_rows WHERE id=NEW.id AND written IS NULL);
 INSERT INTO times(at) SELECT NEW.written WHERE NOT EXISTS (SELECT 1 FROM times WHERE at=NEW.written);
 UPDATE bar_rows SET confirmed=NEW.confirmed,written=(SELECT n FROM times WHERE at=NEW.written),
  open=coalesce(open,CAST(NEW.ohlcv->>'open' AS INTEGER)),high=coalesce(high,CAST(NEW.ohlcv->>'high' AS INTEGER)),
  low=coalesce(low,CAST(NEW.ohlcv->>'low' AS INTEGER)),close=coalesce(close,CAST(NEW.ohlcv->>'close' AS INTEGER)),
  volume=coalesce(volume,CAST(NEW.ohlcv->>'volume' AS INTEGER)) WHERE id=NEW.id;
 UPDATE bar_rows SET ohlcv=NEW.ohlcv WHERE id=NEW.id AND (SELECT ohlcv FROM db1_bars WHERE id=NEW.id) IS NOT NEW.ohlcv;
 SELECT RAISE(ABORT,'DB1_FORM') WHERE NOT EXISTS (SELECT 1 FROM db1_bars b WHERE b.id=NEW.id AND b.symbol=NEW.symbol
  AND b.interval=NEW.interval AND b.start=NEW.start AND b.end=NEW.end AND b.basis=NEW.basis AND b.revision=NEW.revision
  AND b.ohlcv IS NEW.ohlcv AND b.confirmed=NEW.confirmed AND b.available=NEW.available AND b.origin=NEW.origin
  AND b.written=NEW.written);
END;

CREATE TRIGGER db1_sets_insert INSTEAD OF INSERT ON db1_sets BEGIN
 INSERT INTO times(at) SELECT NEW.ready WHERE NOT EXISTS (SELECT 1 FROM times WHERE at=NEW.ready);
 -- Neighbouring bars become one run. A list that skips back and forth keeps one entry per bar.
 INSERT INTO set_rows(id,bar,inputs,version,indicators,render,ready)
  SELECT NEW.id,(SELECT n FROM bar_rows WHERE id=NEW.bar),
   (SELECT json_group_array(json_array(first,size)) FROM (SELECT min(b.n) AS first,count(*) AS size FROM json_each(NEW.inputs) j
     JOIN bar_rows b ON b.id=j.value GROUP BY b.n-j.key ORDER BY min(j.key))),
   NEW.version,NEW.indicators,NEW.render,(SELECT n FROM times WHERE at=NEW.ready);
 UPDATE set_rows SET inputs=(SELECT json_group_array(json_array(n,1)) FROM (SELECT b.n FROM json_each(NEW.inputs) j
   JOIN bar_rows b ON b.id=j.value ORDER BY j.key))
  WHERE id=NEW.id AND (SELECT inputs FROM db1_sets WHERE id=NEW.id) IS NOT NEW.inputs;
 SELECT RAISE(ABORT,'DB1_FORM') WHERE NOT EXISTS (SELECT 1 FROM db1_sets s WHERE s.id=NEW.id AND s.bar=NEW.bar
  AND s.inputs=NEW.inputs AND s.version IS NEW.version AND s.indicators IS NEW.indicators AND s.render IS NEW.render
  AND s.ready=NEW.ready);
END;
