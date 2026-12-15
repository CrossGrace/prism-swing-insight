import https from 'node:https';
import {validateHeaderName, validateHeaderValue} from 'node:http';

const TRUSTED_HOSTS = new Set(['api.openai.com', 'api.perplexity.ai']);

function abortError(reason) {
  if (reason instanceof Error) return reason;
  return new DOMException('The operation was aborted.', 'AbortError');
}

function responseHeaders(headers) {
  return new Headers(headers);
}

class ProviderResponse {
  constructor(status, headers, body) {
    this.status = status;
    this.ok = status >= 200 && status < 300;
    this.headers = responseHeaders(headers);
    this.body = body;
  }

  async json() {
    return JSON.parse(this.body.toString('utf8'));
  }

  async text() {
    return this.body.toString('utf8');
  }
}

function requestHeaders(value, body) {
  let headers;
  if (value == null) headers = {};
  else if (value instanceof Headers) headers = Object.fromEntries(value.entries());
  else if (Array.isArray(value)) headers = Object.fromEntries(value);
  else if (typeof value === 'object') headers = {...value};
  else throw new TypeError('Unsupported provider request headers.');
  for (const [name, headerValue] of Object.entries(headers)) {
    validateHeaderName(name);
    validateHeaderValue(name, headerValue);
  }
  const names = new Set(Object.keys(headers).map(name => name.toLowerCase()));
  if (body != null && !names.has('content-length') && !names.has('transfer-encoding')) {
    headers['content-length'] = String(typeof body === 'string' ? Buffer.byteLength(body) : body.byteLength);
  }
  return Object.keys(headers).length ? Object.freeze(headers) : undefined;
}

const METHOD_PATTERN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

/** Validate and snapshot provider-specific request inputs before any attempt is recorded. */
export function prepareApiUsageProviderRequest(input, init = {}) {
  const url = new URL(typeof input === 'string' || input instanceof URL ? input : input?.url);
  if (url.protocol !== 'https:' || url.port || url.username || url.password || url.hash
      || !TRUSTED_HOSTS.has(url.hostname)) {
    throw new TypeError('Untrusted API usage provider URL.');
  }
  const signal = init.signal ?? input?.signal;
  if (signal?.aborted) throw abortError(signal.reason);

  let body = init.body;
  if (body != null && typeof body !== 'string' && !Buffer.isBuffer(body)
      && !(body instanceof Uint8Array)) {
    throw new TypeError('Unsupported provider request body.');
  }
  if (Buffer.isBuffer(body) || body instanceof Uint8Array) body = Buffer.from(body);
  const method = init.method ?? input?.method ?? 'GET';
  if (typeof method !== 'string' || !METHOD_PATTERN.test(method)) {
    throw new TypeError('Invalid provider request method.');
  }
  const headers = requestHeaders(init.headers ?? input?.headers, body);
  return Object.freeze({url, method, headers, body, signal});
}

/** Dispatch a request whose provider URL, method, headers, body, and signal passed preflight. */
export function dispatchPreparedApiUsageProviderRequest(prepared) {
  const {url, method, headers, body, signal} = prepared;
  if (signal?.aborted) return Promise.reject(abortError(signal.reason));
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (callback, value) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      callback(value);
    };
    const onAbort = () => request.destroy(abortError(signal.reason));
    const request = https.request(url, {
      method,
      headers,
    }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(Buffer.from(chunk)));
      response.once('error', error => finish(reject, error));
      response.once('end', () => finish(resolve, new ProviderResponse(
        response.statusCode ?? 0, response.headers, Buffer.concat(chunks),
      )));
    });
    request.once('error', error => finish(reject, error));
    signal?.addEventListener('abort', onAbort, {once: true});
    if (signal?.aborted) onAbort();
    else request.end(body);
  });
}

/** Explicit Node HTTPS adapter used for production OpenAI and Perplexity dispatches. */
export function apiUsageProviderTransport(input, init = {}) {
  let prepared;
  try { prepared = prepareApiUsageProviderRequest(input, init); }
  catch (error) { return Promise.reject(error); }
  return dispatchPreparedApiUsageProviderRequest(prepared);
}
