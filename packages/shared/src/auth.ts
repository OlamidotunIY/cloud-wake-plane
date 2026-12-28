const textEncoder = new TextEncoder();

/**
 * Constant-time UTF-8 string comparison safe for both Node.js and Cloudflare Workers.
 */
export function constantTimeEqual(a: string, b: string): boolean {
  const bytesA = textEncoder.encode(a);
  const bytesB = textEncoder.encode(b);
  const maxLen = Math.max(bytesA.length, bytesB.length);
  let diff = bytesA.length ^ bytesB.length;
  for (let i = 0; i < maxLen; i++) {
    const ba = i < bytesA.length ? bytesA[i]! : 0;
    const bb = i < bytesB.length ? bytesB[i]! : 0;
    diff |= ba ^ bb;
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
