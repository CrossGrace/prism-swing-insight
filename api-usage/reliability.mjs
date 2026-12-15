import {chmodSync, closeSync, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync, statSync, unlinkSync, writeSync} from 'node:fs';
import path from 'node:path';
import {API_USAGE_SOURCES_BY_PROVIDER, getApiUsageKstDate, isApiUsageAttempt} from './contract.mjs';

const GAP_DIRECTORY = 'api_usage_gaps';
const GAP_CONTENT = Buffer.from('API usage telemetry gap. No request data is stored.\n');
const INTENT_CONTENT = Buffer.from('API usage dispatch intent. No request data is stored.\n');
const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

function isCalendarDate(value) {
  return DAY_PATTERN.test(value) && Number.isFinite(Date.parse(value + 'T00:00:00.000Z'))
    && new Date(value + 'T00:00:00.000Z').toISOString().slice(0, 10) === value;
}

function gapDirectory(databasePath) {
  return path.join(path.dirname(path.resolve(databasePath)), GAP_DIRECTORY);
}

function gapBounds({provider, source, from, through}) {
  if (!API_USAGE_SOURCES_BY_PROVIDER[provider]?.includes(source)
      || !Number.isFinite(Date.parse(from)) || !Number.isFinite(Date.parse(through)) || from > through) {
    throw new TypeError('Invalid API usage telemetry gap.');
  }
  return {provider, source, from: getApiUsageKstDate(from), through: getApiUsageKstDate(through)};
}

function gapName({provider, source, from, through}) {
  return `${provider}__${source}__${from}__${through}.gap`;
}

function syncDirectory(directory) {
  const descriptor = openSync(directory, 'r');
  try { fsyncSync(descriptor); }
  finally { closeSync(descriptor); }
}

function ensureDurableDirectory(target) {
  const resolved = path.resolve(target);
  const root = path.parse(resolved).root;
  let current = root;
  for (const segment of resolved.slice(root.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, segment);
    try { mkdirSync(current, {mode: 0o700}); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
    if (!statSync(current).isDirectory()) throw new Error('API usage telemetry path is not a directory.');
    syncDirectory(path.dirname(current));
  }
}

function writeAll(descriptor, content) {
  let offset = 0;
  while (offset < content.length) {
    const written = writeSync(descriptor, content, offset, content.length - offset);
    if (written <= 0) throw new Error('Could not persist API usage telemetry marker.');
    offset += written;
  }
}

/** Establish a durable per-dispatch fence before the provider transport is invoked. */
export function reserveApiUsageTelemetryIntent(attempt, databasePath) {
  if (!isApiUsageAttempt({...attempt, outcome: 'unresolved'})) {
    throw new TypeError('Invalid API usage dispatch intent.');
  }
  const date = getApiUsageKstDate(attempt.startedAt);
  const directory = gapDirectory(databasePath);
  ensureDurableDirectory(directory);
  chmodSync(directory, 0o700);
  const target = path.join(directory,
    `${attempt.provider}__${attempt.source}__${date}__${attempt.attemptId}.intent`);
  const descriptor = openSync(target, 'wx', 0o600);
  try {
    writeAll(descriptor, INTENT_CONTENT);
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
  syncDirectory(directory);

  let released = false;
  return () => {
    if (released) return;
    try { unlinkSync(target); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    syncDirectory(directory);
    released = true;
  };
}

/** Persist a source/date gap outside SQLite so a busy or failed DB cannot hide it. */
export function recordApiUsageTelemetryGap(value, databasePath) {
  const gap = gapBounds(value);
  const directory = gapDirectory(databasePath);
  mkdirSync(directory, {recursive: true, mode: 0o700});
  chmodSync(directory, 0o700);
  const target = path.join(directory, gapName(gap));
  let descriptor;
  try {
    descriptor = openSync(target, 'wx', 0o600);
    writeSync(descriptor, GAP_CONTENT);
    fsyncSync(descriptor);
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    chmodSync(target, 0o600);
    const existing = readFileSync(target);
    if (!existing.equals(GAP_CONTENT)) throw new Error('Invalid API usage telemetry gap marker.');
    descriptor = openSync(target, 'r');
    fsyncSync(descriptor);
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
  syncDirectory(directory);
}

/** Read durable gaps; malformed or inaccessible markers fail closed at the caller. */
export function readApiUsageTelemetryGaps({databasePath, from, through}) {
  const directory = gapDirectory(databasePath);
  let names;
  try { names = readdirSync(directory); }
  catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  const gaps = new Map();
  for (const name of names) {
    let gap;
    if (name.endsWith('.gap')) {
      const match = /^(openai|perplexity)__([a-z0-9_]+)__(\d{4}-\d\d-\d\d)__(\d{4}-\d\d-\d\d)\.gap$/.exec(name);
      if (!match) throw new Error('Invalid API usage telemetry gap marker.');
      const [, provider, source, start, end] = match;
      if (!API_USAGE_SOURCES_BY_PROVIDER[provider]?.includes(source)
          || !isCalendarDate(start) || !isCalendarDate(end) || start > end
          || !readFileSync(path.join(directory, name)).equals(GAP_CONTENT)) {
        throw new Error('Invalid API usage telemetry gap marker.');
      }
      gap = {provider, source, from: start, through: end};
    } else if (name.endsWith('.intent')) {
      const match = /^(openai|perplexity)__([a-z0-9_]+)__(\d{4}-\d\d-\d\d)__(au_[a-f0-9]{32})\.intent$/.exec(name);
      if (!match) throw new Error('Invalid API usage dispatch intent marker.');
      const [, provider, source, date] = match;
      if (!API_USAGE_SOURCES_BY_PROVIDER[provider]?.includes(source) || !isCalendarDate(date)
          || !readFileSync(path.join(directory, name)).equals(INTENT_CONTENT)) {
        throw new Error('Invalid API usage dispatch intent marker.');
      }
      gap = {provider, source, from: date, through: date};
    } else continue;
    if (gap.through >= from && gap.from <= through) {
      gaps.set([gap.provider, gap.source, gap.from, gap.through].join(':'), gap);
    }
  }
  return [...gaps.values()];
}
