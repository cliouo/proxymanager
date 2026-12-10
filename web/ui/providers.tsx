'use client';

import { ThemeProvider } from 'next-themes';
import { AppToaster } from '@/ui/primitives/feedback';

export function Providers({ children }: { children: React.ReactNode }) {
  return (
    <ThemeProvider attribute="class" defaultTheme="system" enableSystem disableTransitionOnChange>
      {children}
      <AppToaster />
    </ThemeProvider>
  );
}
