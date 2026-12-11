import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  lookup: vi.fn(),
  undiciFetch: vi.fn(),
  agentClose: vi.fn(async () => undefined),
  agentConnectOpts: [] as Array<Record<string, unknown>>,
}));

vi.mock('node:dns/promises', () => ({
  lookup: mocks.lookup,
}));

vi.mock('undici', () => {
  class MockAgent {
    constructor(opts: { connect?: Record<string, unknown> }) {
      if (opts?.connect) mocks.agentConnectOpts.push(opts.connect);
    }
    close = mocks.agentClose;
  }
  return {
    Agent: MockAgent,
    fetch: mocks.undiciFetch,
  };
});

import { safeFetchText } from '@/lib/net/safeFetch';

describe('safeFetchText hop-0 DNS deduplication', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.agentConnectOpts.length = 0;
    mocks.lookup.mockResolvedValue([{ address: '93.184.216.34', family: 4 }]);
  });

  it('resolves DNS exactly once on a non-redirect request while pinning the resolved IP', async () => {
    mocks.undiciFetch.mockResolvedValueOnce(
      new Response('hello world', {
        status: 200,
        headers: { 'content-type': 'text/plain' },
      }),
    );

    const res = await safeFetchText('https://example.com/rules.txt');
    expect(res.text).toBe('hello world');
    expect(res.finalUrl).toBe('https://example.com/rules.txt');
    expect(mocks.lookup).toHaveBeenCalledTimes(1);
    expect(mocks.lookup).toHaveBeenCalledWith('example.com', { all: true, verbatim: true });
    expect(mocks.agentConnectOpts).toHaveLength(1);
    expect(typeof mocks.agentConnectOpts[0].lookup).toBe('function');
  });

  it('still re-validates DNS on every redirect hop', async () => {
    mocks.lookup
      .mockResolvedValueOnce([{ address: '93.184.216.34', family: 4 }])
      .mockResolvedValueOnce([{ address: '1.1.1.1', family: 4 }]);
    mocks.undiciFetch
      .mockResolvedValueOnce(
        new Response(null, {
          status: 302,
          headers: { location: 'https://cdn.example.org/final.txt' },
        }),
      )
      .mockResolvedValueOnce(new Response('redirected', { status: 200 }));

    const res = await safeFetchText('https://example.com/start');
    expect(res.text).toBe('redirected');
    expect(res.finalUrl).toBe('https://cdn.example.org/final.txt');
    expect(mocks.lookup).toHaveBeenCalledTimes(2);
    expect(mocks.lookup).toHaveBeenNthCalledWith(1, 'example.com', { all: true, verbatim: true });
    expect(mocks.lookup).toHaveBeenNthCalledWith(2, 'cdn.example.org', {
      all: true,
      verbatim: true,
    });
  });

  it('still resolves both target host and r.jina.ai in reader mode', async () => {
    mocks.lookup
      .mockResolvedValueOnce([{ address: '93.184.216.34', family: 4 }])
      .mockResolvedValueOnce([{ address: '104.18.0.1', family: 4 }]);
    mocks.undiciFetch.mockResolvedValueOnce(new Response('reader text', { status: 200 }));

    const res = await safeFetchText('https://example.com/article', { reader: true });
    expect(res.text).toBe('reader text');
    expect(mocks.lookup).toHaveBeenCalledTimes(2);
    expect(mocks.lookup).toHaveBeenNthCalledWith(1, 'example.com', { all: true, verbatim: true });
    expect(mocks.lookup).toHaveBeenNthCalledWith(2, 'r.jina.ai', { all: true, verbatim: true });
  });
});
