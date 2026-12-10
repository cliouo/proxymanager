import { describe, expect, it } from 'vitest';
import { GET } from '@/app/api/sub/[token]/route';

describe('GET /api/sub/[token] redirect', () => {
  it('redirects to /api/sub/{token}/default with Cache-Control: private, no-store', async () => {
    const token = 'secret-sub-token-123';
    const res = await GET(new Request(`https://pm.test/api/sub/${token}`), {
      params: Promise.resolve({ token }),
    });

    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe(`/api/sub/${token}/default`);
    expect(res.headers.get('cache-control')).toBe('private, no-store');
  });
});
