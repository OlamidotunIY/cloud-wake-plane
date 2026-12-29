/**
 * Constant-time string comparison safe for both Node.js and Cloudflare Workers.
 */
export function constantTimeEqual(a: string, b: string): boolean {
  const maxLen = Math.max(a.length, b.length);
  let diff = a.length ^ b.length;
  for (let i = 0; i < maxLen; i++) {
    const ca = i < a.length ? a.charCodeAt(i) : 0;
    const cb = i < b.length ? b.charCodeAt(i) : 0;
    diff |= ca ^ cb;
  }
  return diff === 0;
}

export function isValidProjectId(value: string): boolean {
  return /^[a-z0-9][a-z0-9-]{1,48}$/.test(value);
}

export function normalizeHostname(hostHeader: string | null | undefined): string {
  if (!hostHeader) return '';
  return hostHeader.split(':')[0]!.trim().toLowerCase();
}
