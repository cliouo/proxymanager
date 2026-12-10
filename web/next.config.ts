import path from 'node:path';
import type { NextConfig } from 'next';

const nextConfig: NextConfig = {
  devIndicators: false,
  experimental: {
    optimizePackageImports: [
      'lucide-react',
      'motion',
      'motion/react',
      '@dnd-kit/core',
      '@dnd-kit/sortable',
      '@ui-sdk/react',
      '@ui-sdk/core',
    ],
  },
  // 锁 Turbopack 解析根到 `web/`，避免它沿着错误的 lockfile 把仓库父目录
  // 当作 monorepo workspace（防止扫描父目录依赖树导致 dev 模式内存暴涨）。
  turbopack: {
    root: __dirname,
  },
  // 同上：webpack 路径解析也锁在 web/，让 production build 不会越界。
  outputFileTracingRoot: path.join(__dirname),
  async headers() {
    return [
      {
        source: '/api/v1/openapi.json',
        headers: [
          { key: 'Access-Control-Allow-Origin', value: '*' },
          { key: 'Access-Control-Allow-Methods', value: 'GET, HEAD, OPTIONS' },
          {
            key: 'Access-Control-Allow-Headers',
            value:
              'Authorization, Content-Type, Idempotency-Key, If-Match, If-None-Match, X-Fetch-Identity-Revision, X-Source',
          },
          { key: 'Access-Control-Expose-Headers', value: 'ETag, X-Build-Id, Location' },
          { key: 'Access-Control-Max-Age', value: '86400' },
        ],
      },
    ];
  },
};

export default nextConfig;
