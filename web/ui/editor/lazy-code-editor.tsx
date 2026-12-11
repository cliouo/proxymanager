'use client';

import dynamic from 'next/dynamic';
import { createParts } from '@ui-sdk/react/primitive';
import { cn } from '@/ui/lib/cn';
import { codeDocument } from './code-document';
import type { CodeEditorProps } from './code-editor';

const { Root: CodeDocumentRoot } = createParts(codeDocument, { root: 'div' });

/**
 * Lazy-loaded wrapper for `CodeEditor` so routes/dialogs where the YAML editor
 * is rendered do not ship CodeMirror (~140 KB gz) in their initial chunk.
 * Keeps the lightweight `CodeDocumentRoot` mounted immediately so accessibility
 * labels and agent read/write bindings work without waiting for CodeMirror.
 */
const DynamicCodeEditor = dynamic<CodeEditorProps>(
  () => import('./code-editor').then((mod) => mod.CodeEditor),
  {
    ssr: false,
    loading: () => <div aria-busy="true" className="skeleton h-full min-h-[160px] w-full rounded-md" />,
  },
);

export function LazyCodeEditor(props: CodeEditorProps) {
  const { value, onChange, readOnly = false, className, height, minHeight, label, 'aria-label': ariaLabel } = props;
  return (
    <CodeDocumentRoot
      aria-label={ariaLabel ?? label ?? '代码编辑器'}
      value={value}
      readOnly={readOnly}
      onValueChange={(next) => onChange?.(next)}
      className={cn('min-h-0 overflow-hidden text-[12.5px]', className)}
      style={{ height: height ?? '100%', minHeight }}
    >
      <DynamicCodeEditor {...props} bare />
    </CodeDocumentRoot>
  );
}
