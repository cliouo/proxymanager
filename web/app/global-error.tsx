'use client';

import { useEffect } from 'react';

export default function GlobalError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  useEffect(() => {
    console.error('Unhandled global error:', error);
  }, [error]);

  return (
    <html lang="zh-CN">
      <body className="flex min-h-dvh flex-col items-center justify-center bg-[#f2f1ec] px-6 text-center text-[#18181b] dark:bg-[#0a0a0c] dark:text-[#ededef]">
        <div className="flex max-w-md flex-col items-center gap-4 rounded-2xl border border-black/10 bg-white p-8 shadow-sm dark:border-white/10 dark:bg-[#16161a]">
          <h1 className="text-base font-semibold">ProxyManager 遇到意外错误</h1>
          <p className="text-xs leading-relaxed opacity-75">
            应用外壳未能正常加载。你的服务端配置未受影响，请重试或刷新浏览器。
          </p>
          {error.digest && (
            <p className="font-mono text-[11px] opacity-60">错误编号：{error.digest}</p>
          )}
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={reset}
              className="inline-flex h-8 items-center justify-center rounded-md bg-[#18181b] px-3.5 text-xs font-medium text-white dark:bg-[#ededef] dark:text-[#111114]"
            >
              重新加载
            </button>
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="inline-flex h-8 items-center justify-center rounded-md border border-black/15 px-3.5 text-xs font-medium dark:border-white/15"
            >
              刷新页面
            </button>
          </div>
        </div>
      </body>
    </html>
  );
}
