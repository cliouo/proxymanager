'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { Button as UiButton } from '@ui-sdk/react/button';
import { Check, Copy } from 'lucide-react';
import { cn } from '@/ui/lib/cn';
import { appToaster } from './feedback';
import { Tooltip } from './overlay';

export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // Fallback for insecure contexts (http on LAN).
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(area);
    return ok;
  }
}

export function useCopy(timeout = 1600) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<number | null>(null);
  useEffect(() => () => {
    if (timer.current) window.clearTimeout(timer.current);
  }, []);
  const copy = useCallback(
    async (text: string, message?: string) => {
      const ok = await copyText(text);
      if (!ok) {
        appToaster.error('复制失败，请手动选择文本复制');
        return false;
      }
      setCopied(true);
      if (message) appToaster.success(message);
      if (timer.current) window.clearTimeout(timer.current);
      timer.current = window.setTimeout(() => setCopied(false), timeout);
      return true;
    },
    [timeout],
  );
  return { copied, copy };
}

export function CopyIcon({ copied, size = 14 }: { copied: boolean; size?: number }) {
  return (
    <span className="relative inline-flex" style={{ width: size, height: size }}>
      {copied ? (
        <span key="check" className="absolute inset-0 text-ok animate-pop">
          <Check size={size} strokeWidth={2.25} />
        </span>
      ) : (
        <span key="copy" className="absolute inset-0 animate-fade-in">
          <Copy size={size} strokeWidth={1.75} />
        </span>
      )}
    </span>
  );
}

export function CopyButton({
  text,
  label = '复制',
  message,
  className,
  size = 'md',
  showLabel,
}: {
  text: string;
  label?: string;
  message?: string;
  className?: string;
  size?: 'sm' | 'md';
  showLabel?: boolean;
}) {
  const { copied, copy } = useCopy();
  const button = (
    <UiButton
      type="button"
      aria-label={label}
      onClick={(event) => {
        event.stopPropagation();
        void copy(text, message);
      }}
      className={cn(
        'inline-flex shrink-0 items-center justify-center gap-1.5 rounded-md text-ink-3 transition-colors hover:bg-surface-2 hover:text-ink',
        size === 'sm' ? 'h-6 min-w-6 px-1' : 'h-7 min-w-7 px-1.5',
        showLabel && 'border border-line bg-surface px-2.5 text-xs font-medium text-ink-2 shadow-xs',
        className,
      )}
    >
      <CopyIcon copied={copied} size={size === 'sm' ? 13 : 14} />
      {showLabel && <span>{copied ? '已复制' : label}</span>}
    </UiButton>
  );
  return showLabel ? button : <Tooltip content={copied ? '已复制' : label}>{button}</Tooltip>;
}
