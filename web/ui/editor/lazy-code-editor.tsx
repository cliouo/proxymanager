'use client';

import dynamic from 'next/dynamic';
import type { CodeEditorProps } from './code-editor';

/**
 * Lazy-loaded wrapper for `CodeEditor` so routes/dialogs where the YAML editor
 * is hidden by default do not ship CodeMirror (~117 KB gz) in their initial chunk.
 */
export const LazyCodeEditor = dynamic<CodeEditorProps>(
  () => import('./code-editor').then((mod) => mod.CodeEditor),
  {
    ssr: false,
    loading: () => <div aria-busy="true" className="skeleton h-full min-h-[160px] w-full rounded-md" />,
  },
);
