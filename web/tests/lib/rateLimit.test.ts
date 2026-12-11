import { describe, expect, it } from 'vitest';
import { clientIp } from '@/lib/rateLimit';

function reqWithHeaders(headers: Record<string, string>): Request {
  return new Request('https://pm.test/api/v1/base', { headers });
}

describe('clientIp header precedence', () => {
  it('prefers x-vercel-forwarded-for over x-real-ip and x-forwarded-for', () => {
    const req = reqWithHeaders({
      'x-vercel-forwarded-for': '203.0.113.10, 10.0.0.1',
      'x-real-ip': '198.51.100.2',
      'x-forwarded-for': '1.2.3.4, 5.6.7.8',
    });
    expect(clientIp(req)).toBe('203.0.113.10');
  });

  it('prefers x-real-ip over spoofable x-forwarded-for when x-vercel-forwarded-for is absent', () => {
    const req = reqWithHeaders({
      'x-real-ip': '198.51.100.2',
      'x-forwarded-for': '1.2.3.4, 5.6.7.8',
    });
    expect(clientIp(req)).toBe('198.51.100.2');
  });

  it('falls back to first x-forwarded-for entry when Vercel/real-ip headers are absent or blank', () => {
    const req = reqWithHeaders({
      'x-vercel-forwarded-for': '   ',
      'x-real-ip': '  ',
      'x-forwarded-for': ' 192.0.2.55 , 10.0.0.2 ',
    });
    expect(clientIp(req)).toBe('192.0.2.55');
  });

  it('returns unknown when no proxy IP headers are present', () => {
    expect(clientIp(reqWithHeaders({}))).toBe('unknown');
  });
});
