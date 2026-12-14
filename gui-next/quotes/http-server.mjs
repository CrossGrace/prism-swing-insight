import {createServer} from 'node:http';
import {envelope, errorEnvelope, validateApiEnvelope, validateQuoteSnapshot} from '../contracts/contract.mjs';
import {QuoteServiceError} from './service.mjs';

function headers(contentType) {
  return {
    'Content-Type': contentType,
    'Cache-Control': 'no-store',
    'Content-Security-Policy': "default-src 'none'; connect-src 'self'; frame-ancestors 'none'; form-action 'none'; base-uri 'none'",
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'X-Frame-Options': 'DENY',
    'Cross-Origin-Resource-Policy': 'same-origin',
  };
}

function sendJson(response, body, status = 200) {
  response.writeHead(status, headers('application/json; charset=utf-8'));
  response.end(JSON.stringify(body));
}

function querySymbol(url) {
  const values = [...url.searchParams.entries()];
  if (values.some(([key]) => key !== 'symbol')) throw new QuoteServiceError('QUERY_KEY_NOT_ALLOWLISTED', 'Only the symbol query is available.');
  if (values.filter(([key]) => key === 'symbol').length > 1) throw new QuoteServiceError('DUPLICATE_QUERY_VALUE', 'Repeated query values are not accepted.');
  const symbol = url.searchParams.get('symbol');
  if (!symbol) throw new QuoteServiceError('SYMBOL_REQUIRED', 'A symbol is required.');
  return symbol;
}

function loopbackRequest(request) {
  const host = request.headers.host ?? '';
  const remote = request.socket.remoteAddress ?? '';
  const loopbackHost = /^(?:127\.0\.0\.1|localhost)(?::\d+)?$/.test(host);
  const loopbackAddress = remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1';
  return loopbackHost && loopbackAddress;
}

/** GET-only handler that S10 can mount on the existing loopback server. */
export function createQuoteRequestHandler({service} = {}) {
  if (!service || typeof service.getQuote !== 'function') throw new TypeError('A MockQuoteService is required.');
  return async (request, response) => {
    if (!loopbackRequest(request)) {
      sendJson(response, errorEnvelope('LOOPBACK_ONLY', 'Synthetic quote service is available only on loopback.'), 403);
      return;
    }
    if (request.method !== 'GET') {
      response.writeHead(405, {...headers('application/json; charset=utf-8'), Allow: 'GET'});
      response.end(JSON.stringify(errorEnvelope('METHOD_NOT_ALLOWED', 'Only GET is available.')));
      return;
    }
    let url;
    try { url = new URL(request.url ?? '/', 'http://127.0.0.1'); }
    catch {
      sendJson(response, errorEnvelope('INVALID_URL', 'Request URL is invalid.'), 400);
      return;
    }
    if (url.pathname !== '/api/gui/v1/quotes') {
      sendJson(response, errorEnvelope('ROUTE_NOT_FOUND', 'Synthetic quote route was not found.'), 404);
      return;
    }
    try {
      const symbol = querySymbol(url);
      const quote = await service.getQuote(symbol);
      const validation = validateQuoteSnapshot(quote, symbol);
      if (!validation.valid) throw new QuoteServiceError('QUOTE_VALIDATION_FAILED', 'Synthetic quote failed v1 validation.', 500, false, validation.errors);
      const body = envelope('quotes', quote, {
        sourceState: quote.provenance.evidenceState,
        asOf: quote.exchangeAt,
      });
      if (!validateApiEnvelope(body, 'quotes').valid) throw new QuoteServiceError('QUOTE_ENVELOPE_INVALID', 'Synthetic quote envelope failed v1 validation.', 500);
      sendJson(response, body);
    } catch (error) {
      if (error instanceof QuoteServiceError) {
        const body = errorEnvelope(error.code, error.message, error.retryable);
        if (error.details) body.error.details = error.details;
        sendJson(response, body, error.status);
        return;
      }
      sendJson(response, errorEnvelope('QUOTE_SERVICE_FAILED', 'Synthetic quote request failed.'), 500);
    }
  };
}

/** Start on loopback only; port zero asks the OS for an unused port. */
export async function startQuoteHttpServer({service, port = 0} = {}) {
  if (!Number.isInteger(port) || port < 0 || port > 65_535) throw new TypeError('Port must be between zero and 65535.');
  const server = createServer(createQuoteRequestHandler({service}));
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  return server;
}
