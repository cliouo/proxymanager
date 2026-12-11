import { createHash } from 'node:crypto';

/** RFC 9110-ish If-None-Match check: exact entity-tag match in the list, or `*`. */
export function etagMatches(ifNoneMatch: string, etag: string): boolean {
  if (ifNoneMatch.trim() === '*') return true;
  return ifNoneMatch
    .split(',')
    .map((t) => t.trim())
    .some((t) => t === etag || t === `W/${etag}`);
}

/**
 * RFC 9110 weak comparison for `If-None-Match`: supports weak (`W/"..."`) and
 * strong (`"..."`) ETags, comma-separated tag lists, and `*`.
 */
export function weakEtagMatches(ifNoneMatch: string | null, etag: string): boolean {
  if (!ifNoneMatch) return false;
  const target = etag.trim().replace(/^W\//, '');
  if (!target) return false;
  for (const part of ifNoneMatch.split(',')) {
    const trimmed = part.trim();
    if (trimmed === '*') return true;
    if (trimmed.replace(/^W\//, '') === target) return true;
  }
  return false;
}

/** Strong ETag from response body content — quoted, ready for the header. */
export function contentEtag(body: string): string {
  return `"${createHash('sha256').update(body, 'utf8').digest('hex').slice(0, 32)}"`;
}
