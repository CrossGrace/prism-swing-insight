import {appendFile} from 'node:fs/promises';
import {createCipheriv, createDecipheriv, randomBytes, scryptSync} from 'node:crypto';
import {pathToFileURL} from 'node:url';

const TABLE = 'prism_kis_access_token_cache';
const CACHE_ID = 'minute-ingest';
const TOKEN_URL = 'https://openapi.koreainvestment.com:9443/oauth2/tokenP';
const CACHE_VALIDITY_MS = 23 * 60 * 60 * 1000;

function b64(value) { return Buffer.from(value).toString('base64url'); }

function cacheHeaders(serviceKey) {
  return {apikey: serviceKey, Authorization: 'Bearer ' + serviceKey,
    Accept: 'application/json', 'Content-Type': 'application/json'};
}

function encryptToken(token, appSecret) {
  const salt = randomBytes(16);
  const nonce = randomBytes(12);
  const key = scryptSync(appSecret, salt, 32);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(Buffer.from(CACHE_ID));
  const ciphertext = Buffer.concat([cipher.update(token, 'utf8'), cipher.final()]);
  return {ciphertext: b64(ciphertext), salt: b64(salt), nonce: b64(nonce), auth_tag: b64(cipher.getAuthTag())};
}

function decryptToken(row, appSecret) {
  try {
    const salt = Buffer.from(row.salt, 'base64url');
    const nonce = Buffer.from(row.nonce, 'base64url');
    const ciphertext = Buffer.from(row.ciphertext, 'base64url');
    const authTag = Buffer.from(row.auth_tag, 'base64url');
    if (salt.length !== 16 || nonce.length !== 12 || authTag.length !== 16 || !ciphertext.length) throw new Error();
    const key = scryptSync(appSecret, salt, 32);
    const decipher = createDecipheriv('aes-256-gcm', key, nonce);
    decipher.setAAD(Buffer.from(CACHE_ID));
    decipher.setAuthTag(authTag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
  } catch {
    throw new Error('KIS_TOKEN_CACHE_DECRYPT_FAILED');
  }
}

async function fetchJson(fetcher, url, options, failureCode) {
  let response;
  try { response = await fetcher(url, {...options, redirect: 'error'}); }
  catch { throw new Error(failureCode); }
  if (!response.ok) throw new Error(failureCode);
  if (response.status === 204) return null;
  let body;
  try { body = await response.text(); }
  catch { throw new Error(failureCode); }
  if (!body) return null;
  try { return JSON.parse(body); }
  catch { throw new Error(failureCode); }
}

export async function cacheOrIssueKisAccessToken({supabaseUrl, serviceKey, appKey, appSecret,
  fetcher = fetch, now = Date.now} = {}) {
  if (![supabaseUrl, serviceKey, appKey, appSecret].every(value => typeof value === 'string' && value.trim())) {
    throw new Error('KIS_TOKEN_CACHE_CONFIGURATION_REQUIRED');
  }
  const base = supabaseUrl.replace(/\/$/, '') + '/rest/v1/' + TABLE;
  const headers = cacheHeaders(serviceKey);
  const params = new URLSearchParams({id: 'eq.' + CACHE_ID,
    select: 'ciphertext,salt,nonce,auth_tag,expires_at', limit: '1'});
  const rows = await fetchJson(fetcher, base + '?' + params, {headers}, 'KIS_TOKEN_CACHE_READ_FAILED');
  if (!Array.isArray(rows)) throw new Error('KIS_TOKEN_CACHE_READ_FAILED');

  const currentTime = now();
  const cached = rows.find(row => Date.parse(row.expires_at) > currentTime + 5 * 60_000);
  if (cached) {
    const token = decryptToken(cached, appSecret.trim());
    if (!/^[A-Za-z0-9._~-]{16,4096}$/.test(token)) throw new Error('KIS_TOKEN_CACHE_INVALID');
    return {token, source: 'cache'};
  }

  const issued = await fetchJson(fetcher, TOKEN_URL, {
    method: 'POST', headers: {'Content-Type': 'application/json; charset=utf-8'},
    body: JSON.stringify({grant_type: 'client_credentials', appkey: appKey.trim(), appsecret: appSecret.trim()}),
  }, 'KIS_TOKEN_ISSUE_FAILED');
  const token = issued.access_token;
  if (typeof token !== 'string' || !/^[A-Za-z0-9._~-]{16,4096}$/.test(token)) {
    throw new Error('KIS_TOKEN_ISSUE_FAILED');
  }
  const encrypted = encryptToken(token, appSecret.trim());
  const row = {id: CACHE_ID, ...encrypted,
    expires_at: new Date(currentTime + CACHE_VALIDITY_MS).toISOString(),
    updated_at: new Date(currentTime).toISOString()};
  await fetchJson(fetcher, base + '?on_conflict=id', {method: 'POST', headers: {
    ...headers, Prefer: 'resolution=merge-duplicates,return=minimal',
  }, body: JSON.stringify(row)}, 'KIS_TOKEN_CACHE_WRITE_FAILED');
  return {token, source: 'issued'};
}

export async function installGithubToken(token, envFile = process.env.GITHUB_ENV) {
  if (!/^[A-Za-z0-9._~-]{16,4096}$/.test(token)) throw new Error('KIS_TOKEN_CACHE_INVALID');
  process.stdout.write('::add-mask::' + token + '\n');
  if (envFile) await appendFile(envFile, 'KIS_ACCESS_TOKEN=' + token + '\n', {encoding: 'utf8', mode: 0o600});
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const result = await cacheOrIssueKisAccessToken({supabaseUrl: process.env.SUPABASE_URL,
      serviceKey: process.env.SUPABASE_SECRET_KEY, appKey: process.env.KIS_APP_KEY,
      appSecret: process.env.KIS_APP_SECRET});
    await installGithubToken(result.token);
    console.log('KIS access token ' + (result.source === 'cache' ? 'reused' : 'issued') + ' and masked for this job.');
  } catch {
    console.error('KIS_ACCESS_TOKEN_CACHE_FAILED');
    process.exitCode = 1;
  }
}
