'use client';

import { useEffect } from 'react';
import Link from 'next/link';
import { RefreshCw, TriangleAlert } from 'lucide-react';
import { Button } from '@/ui/primitives';

export default function AppError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  useEffect(() => {
    console.error('Unhandled route error:', error);
  }, [error]);

  return (
    <div className="flex min-h-[60dvh] flex-col items-center justify-center gap-4 px-6 py-12 text-center">
      <span className="flex size-12 items-center justify-center rounded-2xl border border-bad/25 bg-bad-soft text-bad shadow-xs">
        <TriangleAlert size={20} />
      </span>
      <div className="max-w-md">
        <h1 className="text-base font-semibold tracking-tight text-ink">页面遇到意外错误</h1>
        <p className="mt-1.5 text-xs leading-relaxed text-ink-3">
          刚才的渲染未能完成。你的配置数据仍然安全，可以尝试重新加载这个页面。
        </p>
        {error.digest && (
          <p className="mt-2 font-mono text-[11px] text-ink-4">错误编号：{error.digest}</p>
        )}
      </div>
      <div className="flex items-center gap-2">
        <Button variant="primary" size="sm" icon={RefreshCw} onClick={reset}>
          重新尝试
        </Button>
        <Button asChild variant="secondary" size="sm">
          <Link href="/">回到首页</Link>
        </Button>
      </div>
    </div>
  );
}
