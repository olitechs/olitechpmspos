// Stable identifiers and scope helpers for the offline layer.

export function createUuid() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  // RFC 4122 v4 fallback for environments without crypto.randomUUID.
  const bytes = new Uint8Array(16);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < 16; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function isUuid(value) {
  return typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

/**
 * A scope couples a user and property. Records from different users or
 * properties can never be read through another scope even when they share a
 * device. Cached data is never treated as a permission authority.
 */
export function createScopeId({ userId, propertyId }) {
  if (!userId) throw new Error('A signed-in user is required to create an offline scope.');
  if (!propertyId) throw new Error('A property is required to create an offline scope.');
  return `u:${encodeURIComponent(String(userId))}:p:${encodeURIComponent(String(propertyId))}`;
}

export function parseScopeId(scopeId) {
  if (typeof scopeId !== 'string') return null;
  const match = /^u:([^:]+):p:(.+)$/.exec(scopeId);
  if (!match) return null;
  return { userId: decodeURIComponent(match[1]), propertyId: decodeURIComponent(match[2]) };
}

export function scopeIdFromUser(user) {
  const userId = user?.id;
  const propertyId = user?.property?.id;
  if (!userId || !propertyId) return null;
  return createScopeId({ userId, propertyId });
}
