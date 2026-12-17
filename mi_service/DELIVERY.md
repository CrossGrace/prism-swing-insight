# Offline MI delivery v1

The legacy Prod collector in deploy/local-mi.py and deploy/local-mi-schedule.mjs
targets the application store. The independent MI server reads mi.sqlite3.
Neither serving it nor running fixture-update provides live DAILY reports.
This one-file writer has no timer, credentials, upstream fetch or automatic dispatch.
Use only with independently reviewed, unsealed market inputs. Structural checks
cannot authenticate a source or verify a calendar.

## Isolated check

```sh
root=$(mktemp -d)
python3 -m mi_service --root "$root/db" init
printf '%s\n' '{"kind":"fred","entity":"FRED.DGS10","day":"2026-01-05","vintage":"check"}' > "$root/check.json"
python3 -m mi_service.delivery --root "$root/db" "$root/check.json"
```

Expected status is unknown. This checks a slot without creating a value.
The default lane is fixture. Archive delivery requires both an archive root
and explicit --archive. Never feed test data to a shared archive.

## Contract

One JSON object up to 1 MiB. Required fields are kind, entity, day (ISO
reference or report date), vintage (stable release token). Optional ISO timestamps
with offset are due_at (verified schedule) and announced_at (actual publication).
Only supply documented times. A known announcement takes precedence, future
announcements are rejected. Otherwise check time before due_at means not_due,
at or after means due, and an absent schedule means unknown. This does not
infer publication, holidays or provider errors from a calendar date.

Omit body for a schedule check. Due without a file records missing/no_delivery.
A supplied body requires due status. The writer records local handling time
as received_at, independently of announcement and final receipt at. It cannot
recover upstream network receipt time. An empty FRED response means missing/no_data.
Invalid bodies record error/invalid_delivery with no partial writes. Invalid
envelopes and conflicting changes to a completed release fail before a new
receipt. Repeat completed input is idempotent. Corrections require a new vintage.

* fred uses FRED.<supported ID> and the existing single-date observations
  response with count, date, realtime_start and value. CPIAUCSL and UNRATE
  reference the first of the month. A vintage date is not an announcement.
* ohlcv uses KR.010060 and body fields entity, day, slot (1d), provider,
  ohlcv (five numeric values) and optional priceBasis (raw, adjusted, unknown).
* daily_pair uses KR.010060 and an ordered pair of existing DAILY exports.
  Both require matching report_date, phase late, collected_at or captured_at.
  GLOBAL requires indicators with id, source, numeric value and observationDate.
  Stock requires ticker 010060 and sections with summary and HTTPS sources.
  Both commit together. The original capture time is retained. Availability
  cannot precede receipt. Existing DAILY content digests remain row versions.

GET /v1/receipts adds delivery details for source delivery.v1, target import.
The optional receipt_delivery_v1 table is created transactionally on first use.
GET /v1/today issues skips not_due checks without clearing earlier errors.
Use receipts for prior reference dates. Check status in JSON even on exit zero.
Raw series never synthesize DAILY. Late or reconstructed files remain retrospective.
This path cannot satisfy a contemporaneous paper gate. A separately authorized
producer must verify publication calendars, live capture and a complete GLOBAL
and OCI report at the decision cutoff. Keep unknown errors blocking until the
consumer can prove they are unrelated to required evidence.
