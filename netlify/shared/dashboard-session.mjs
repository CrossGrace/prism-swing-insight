export const cookieName = '__Host-prism-session';

export async function dashboardSigningKey(sessionKey) {
  return crypto.subtle.importKey('raw', new TextEncoder().encode(sessionKey),
    {name: 'HMAC', hash: 'SHA-256'}, false, ['sign', 'verify']);
}

export async function validDashboardSession(request, key, now = Math.floor(Date.now() / 1000)) {
  const cookie = (request.headers.get('cookie') ?? '').split(/;\s*/)
    .find(entry => entry.startsWith(cookieName + '='))?.slice(cookieName.length + 1) ?? '';
  const match = cookie.match(/^(\d{10,12})\.([A-Za-z0-9+/]{43}=)$/);
  if (!match || Number(match[1]) <= now) return false;
  const signature = Uint8Array.from(atob(match[2]), char => char.charCodeAt(0));
  return crypto.subtle.verify('HMAC', key, signature, new TextEncoder().encode('session:' + match[1]));
}
