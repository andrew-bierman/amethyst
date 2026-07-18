/**
 * Constant-time-ish string comparison. Avoids a short-circuiting `===`/`!==`
 * leaking prefix-match timing -- used for both the API-key hash check
 * (registry-do.ts) and the admin route's shared-secret check (index.ts).
 */
export function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
