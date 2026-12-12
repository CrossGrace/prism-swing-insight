function normalizeHttpsOrigin(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  try {
    const parsed = new URL(value.trim());
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password
        || parsed.pathname !== '/' || parsed.search || parsed.hash) return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

export function isAllowedRequestOrigin(origin, localOrigin, configuredPublicOrigin) {
  if (typeof origin !== 'string' || !origin) return false;
  if (origin === localOrigin) return true;
  return normalizeHttpsOrigin(configuredPublicOrigin) === origin;
}