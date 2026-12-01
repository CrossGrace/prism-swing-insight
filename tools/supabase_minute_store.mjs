export async function requestDatasets(url, key, query, {method = 'GET', body} = {}) {
  const endpoint = new URL('/rest/v1/prism_minute_datasets', url);
  if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password) {
    throw new Error('SUPABASE_URL must use HTTPS without credentials.');
  }
  endpoint.search = new URLSearchParams(query);
  const headers = {apikey: key};
  // Legacy service-role keys are JWTs. New secret keys belong only in apikey.
  if (!key.startsWith('sb_secret_')) headers.Authorization = 'Bearer ' + key;
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    headers.Prefer = 'resolution=ignore-duplicates,return=minimal';
  }
  const response = await fetch(endpoint, {
    method, headers, body, redirect: 'error', signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) throw new Error('Supabase Data API returned HTTP ' + response.status + '.');
  return response;
}
