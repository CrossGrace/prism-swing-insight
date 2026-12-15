import assert from "node:assert/strict";
import test from "node:test";

import {
  API_USAGE_ATTEMPT_ID_PATTERN,
  API_USAGE_CONTRACT_VERSION,
  API_USAGE_SOURCES_BY_PROVIDER,
  API_USAGE_TIME_ZONE,
  API_USAGE_WINDOW_DAYS,
  assertApiUsageSnapshot,
  createUnobservedApiUsageSnapshot,
  getApiUsageKstDate,
  getApiUsageKstWindow,
  isApiUsageAttempt,
  isApiUsageAttemptId,
  isApiUsageSnapshot,
} from "./contract.mjs";
import {API_USAGE_SYNTHETIC_FIXTURE as fixture} from "./fixtures.mjs";

const clone = (value) => structuredClone(value);

function uniqueAttempts(records) {
  const byId = new Map();
  for (const record of records) {
    const previous = byId.get(record.attemptId);
    if (previous && JSON.stringify(previous) !== JSON.stringify(record)) {
      throw new Error("Conflicting records for an attempt ID.");
    }
    byId.set(record.attemptId, record);
  }
  return [...byId.values()];
}

function countAttemptsFor(uniqueRecords, date, provider) {
  const records = uniqueRecords.filter((record) =>
    record.provider === provider && getApiUsageKstDate(record.startedAt) === date);
  const succeeded = records.filter((record) => record.outcome === "success").length;
  const failed = records.filter((record) =>
    record.outcome === "http_failure" || record.outcome === "transport_failure").length;
  const unresolved = records.filter((record) => record.outcome === "unresolved").length;
  return {attempts: records.length, succeeded, failed, unresolved};
}

function countMetric(snapshotMetric) {
  const {coverage, ...counts} = snapshotMetric;
  return coverage === "missing" ? null : counts;
}

test("fixture matches the exact aggregate-only seven-day snapshot shape", () => {
  assert.equal(fixture.expectedSnapshot.contract, API_USAGE_CONTRACT_VERSION);
  assert.equal(fixture.expectedSnapshot.timezone, API_USAGE_TIME_ZONE);
  assert.equal(fixture.expectedSnapshot.days, API_USAGE_WINDOW_DAYS);
  assert.equal(isApiUsageSnapshot(fixture.expectedSnapshot), true);
  assert.strictEqual(assertApiUsageSnapshot(fixture.expectedSnapshot), fixture.expectedSnapshot);
  assert.deepEqual(
    fixture.expectedSnapshot.daily.map(({date}) => date),
    getApiUsageKstWindow(fixture.asOf).dates,
  );
});

test("KST dates change at 15:00 UTC and the window is seven consecutive KST dates", () => {
  assert.equal(getApiUsageKstDate("2026-12-14T14:59:59.000Z"), "2026-12-14");
  assert.equal(getApiUsageKstDate("2026-12-14T15:00:00.000Z"), "2026-12-15");
  assert.deepEqual(getApiUsageKstWindow("2026-12-14T15:00:00.000Z").dates, [
    "2026-12-09",
    "2026-12-10",
    "2026-12-11",
    "2026-12-12",
    "2026-12-13",
    "2026-12-14",
    "2026-12-15",
  ]);
});

test("attempt identity de-duplicates repeated delivery but preserves retries", () => {
  assert.equal(API_USAGE_ATTEMPT_ID_PATTERN.test("au_0123456789abcdef0123456789abcdef"), true);
  const records = fixture.receivedAttempts;
  for (const record of records) assert.equal(isApiUsageAttempt(record), true);

  const unique = uniqueAttempts(records);
  assert.equal(records.length, unique.length + 1);
  assert.equal(unique.filter((record) => record.attemptId.endsWith("0003")).length, 1);

  const retryRecords = unique.filter((record) =>
    record.provider === "openai" && getApiUsageKstDate(record.startedAt) === "2026-12-09");
  assert.equal(retryRecords.length, 2);
  assert.notEqual(retryRecords[0].attemptId, retryRecords[1].attemptId);
  assert.equal(retryRecords[0].outcome, "http_failure");
  assert.equal(retryRecords[1].outcome, "success");
});

test("synthetic attempt counts reconcile without turning missing coverage into zero", () => {
  const unique = uniqueAttempts(fixture.receivedAttempts);
  for (const day of fixture.expectedSnapshot.daily) {
    for (const provider of ["openai", "perplexity"]) {
      const expected = countMetric(day[provider]);
      if (expected === null) continue;
      assert.deepEqual(countAttemptsFor(unique, day.date, provider), expected);
    }
  }
  assert.equal(fixture.expectedSnapshot.daily[1].perplexity.attempts, null);
  assert.equal(fixture.expectedSnapshot.daily[2].openai.attempts, 0);
});

test("attempt records reject unknown providers, sources, IDs, and privacy-sensitive fields", () => {
  const valid = fixture.receivedAttempts[0];
  assert.equal(isApiUsageAttemptId(valid.attemptId), true);
  assert.equal(isApiUsageAttemptId("provider-request-id"), false);
  assert.equal(isApiUsageAttempt({...valid, provider: "other"}), false);
  assert.equal(isApiUsageAttempt({...valid, source: "unknown_module"}), false);
  assert.equal(isApiUsageAttempt({...valid, requestBody: "synthetic secret"}), false);
  assert.equal(isApiUsageAttempt({...valid, apiKey: "synthetic key"}), false);
});

test("snapshot validator rejects inconsistent counts, date ranges, and extra fields", () => {
  const invalidCounts = clone(fixture.expectedSnapshot);
  invalidCounts.daily[0].openai.attempts = 2;
  assert.equal(isApiUsageSnapshot(invalidCounts), false);

  const invalidDates = clone(fixture.expectedSnapshot);
  invalidDates.daily[0].date = "2026-12-07";
  assert.equal(isApiUsageSnapshot(invalidDates), false);

  const exposedField = clone(fixture.expectedSnapshot);
  exposedField.requestBody = "synthetic prompt";
  assert.equal(isApiUsageSnapshot(exposedField), false);

  const brokenMissing = clone(fixture.expectedSnapshot);
  brokenMissing.daily[0].perplexity.attempts = 0;
  assert.equal(isApiUsageSnapshot(brokenMissing), false);
});

test("unobserved baseline carries null counts for all seven days and validates", () => {
  const snapshot = createUnobservedApiUsageSnapshot(fixture.asOf);
  assert.equal(isApiUsageSnapshot(snapshot), true);
  assert.equal(snapshot.daily.length, 7);
  for (const day of snapshot.daily) {
    for (const provider of Object.keys(API_USAGE_SOURCES_BY_PROVIDER)) {
      assert.equal(day[provider].coverage, "missing");
      assert.equal(day[provider].attempts, null);
    }
  }
});

test("invalid instants are rejected and validator errors do not echo input data", () => {
  assert.throws(() => getApiUsageKstWindow("2026-12-14"), TypeError);
  assert.throws(() => getApiUsageKstDate("not-an-instant"), TypeError);
  const sensitive = {apiKey: "synthetic-key-value"};
  assert.throws(() => assertApiUsageSnapshot(sensitive), (error) => {
    assert.equal(error instanceof TypeError, true);
    assert.equal(error.message.includes("synthetic-key-value"), false);
    return true;
  });
});
