import { describe, expect, it, vi } from 'vitest';
import { contentEtag } from '@/lib/http/etag';
import { nodeExportResponse } from '@/lib/http/providerResponse';
import { subscriptionTrafficFromNodes } from '@/lib/proxies/infoNodes';
import { parseTrafficHeader } from '@/lib/services/subscriptionFetcher';
import type { SubscriptionTraffic } from '@/schemas';

function userinfo(traffic: SubscriptionTraffic | undefined): string | null {
  return nodeExportResponse(new Request('https://pm.test/provider'), {
    yaml: 'proxies: []', proxies: [], proxyCount: 0, stale: false, memberErrors: [], traffic,
  }, 'provider').headers.get('Subscription-Userinfo');
}

describe('Subscription-Userinfo export', () => {
  it.each([
    ['剩余流量: 10 GB', null],
    ['到期时间: 2027-06-24', 'expire=1813795200'],
    ['当前流量: 1 GB', 'download=1073741824'],
    ['当前流量: 0 GB / 5 GB', 'download=0; total=5368709120'],
  ])('omits unavailable metrics inferred from %s', (label, expected) => {
    expect(userinfo(subscriptionTrafficFromNodes([label]))).toBe(expected);
  });

  it('still forwards upstream counters that are explicitly zero', () => {
    expect(userinfo(parseTrafficHeader('upload=0; download=1; total=0; expire=0')))
      .toBe('upload=0; download=1; total=0; expire=0');
  });
});

describe('nodeExportResponse lazy YAML serialization', () => {
  it('never evaluates result.yaml when serving format=base64, while preserving output & ETag', async () => {
    const yamlGetter = vi.fn(() => 'proxies:\n  - name: HK-1\n');
    const result = {
      get yaml() {
        return yamlGetter();
      },
      proxies: [
        {
          name: 'HK-1',
          type: 'ss',
          server: '1.1.1.1',
          port: 443,
          cipher: 'aes-128-gcm',
          password: 'secret',
        },
      ],
      proxyCount: 1,
      stale: false,
      memberErrors: [],
    };

    const base64Res = nodeExportResponse(
      new Request('https://pm.test/provider?format=base64'),
      result,
      'provider',
      'base64',
    );
    expect(base64Res.status).toBe(200);
    expect(yamlGetter).not.toHaveBeenCalled();
    const base64Body = await base64Res.text();
    expect(base64Res.headers.get('etag')).toBe(contentEtag(base64Body));
    expect(base64Res.headers.get('x-proxy-count')).toBe('1');

    const clashRes = nodeExportResponse(
      new Request('https://pm.test/provider'),
      result,
      'provider',
      'clash',
    );
    expect(clashRes.status).toBe(200);
    expect(yamlGetter).toHaveBeenCalledTimes(1);
    expect(await clashRes.text()).toBe('proxies:\n  - name: HK-1\n');
  });
});
