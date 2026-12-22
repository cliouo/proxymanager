'use client';

import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Button as UiButton } from '@ui-sdk/react/button';
import {
  closestCenter,
  DndContext,
  KeyboardSensor,
  PointerSensor,
  useSensor,
  useSensors,
  type DragEndEvent,
} from '@dnd-kit/core';
import {
  SortableContext,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  ArrowUpToLine,
  Ban,
  GripVertical,
  Info,
  PinOff,
  RotateCcw,
  Search,
  X,
} from 'lucide-react';
import { DataView } from '@/ui/agent';
import type { ProxyGroupType } from '@/ui/data/types';
import { cn } from '@/ui/lib/cn';
import { Badge, Button, Input, notify } from '@/ui/primitives';
import { PolicyChip } from '@/ui/viz/lines';
import { describeNode, NodeName } from '@/ui/viz/nodes';
import { lockX, Note } from './bits';
import {
  dropRecords,
  moveMember,
  orderFrom,
  pinMember,
  setFixedMembers,
  staleRecords,
  type Draft,
  type MemberKind,
  type MembersView,
} from './model';

const COLLAPSED_ROWS = 60;

const TYPE_HINT: Record<ProxyGroupType, string> = {
  fallback:
    '按从上到下的顺序回退。如果在客户端里手动固定过某个节点，客户端会优先用它，直到它失效。',
  select: '第一个是默认出口，只对还没有本地选择记忆的客户端生效。',
  'url-test': '按测速结果自动选择，顺序影响不大；不想参与测速的节点可以直接排除。',
  'load-balance': '流量分摊给所有成员，顺序影响不大；不想分到流量的节点可以直接排除。',
};

interface RowActions {
  move: (name: string, step: -1 | 1) => void;
  pin: (name: string) => void;
  exclude: (name: string) => void;
  unfix: (name: string) => void;
}

function RowButton({
  label,
  icon: Icon,
  disabled,
  onClick,
}: {
  label: string;
  icon: typeof ArrowUp;
  disabled?: boolean;
  onClick: () => void;
}) {
  return (
    <UiButton
      type="button"
      aria-label={label}
      title={label}
      disabled={disabled}
      onClick={onClick}
      className="flex size-6 shrink-0 items-center justify-center rounded text-ink-4 hover:bg-surface-2 hover:text-ink disabled:opacity-30 disabled:hover:bg-transparent"
    >
      <Icon size={13} />
    </UiButton>
  );
}

/** Everything but the drag handle; memoized so dragging only re-renders transforms. */
const RowBody = memo(function RowBody({
  name,
  position,
  total,
  kind,
  fixed,
  isDefault,
  readOnly,
  searching,
  actions,
}: {
  name: string;
  position: number;
  total: number;
  kind: MemberKind;
  fixed: boolean;
  isDefault: boolean;
  readOnly: boolean;
  searching: boolean;
  actions: RowActions;
}) {
  return (
    <>
      <span className="tnum w-7 shrink-0 text-right text-[11px] text-ink-4">{position}</span>
      <span className="flex min-w-0 flex-1 items-center gap-2">
        {kind === 'group' || kind === 'builtin' ? (
          <PolicyChip policy={name} size="sm" />
        ) : (
          <NodeName name={name} className="text-[13px] text-ink" />
        )}
        {isDefault && <Badge tone="accent">默认</Badge>}
        {fixed && <Badge>固定</Badge>}
      </span>
      {!readOnly && (
        <span className="flex shrink-0 items-center">
          {!searching && (
            <>
              <RowButton
                label={`上移「${name}」`}
                icon={ArrowUp}
                disabled={position === 1}
                onClick={() => actions.move(name, -1)}
              />
              <RowButton
                label={`下移「${name}」`}
                icon={ArrowDown}
                disabled={position === total}
                onClick={() => actions.move(name, 1)}
              />
            </>
          )}
          <RowButton
            label={`置顶「${name}」`}
            icon={ArrowUpToLine}
            disabled={position === 1}
            onClick={() => actions.pin(name)}
          />
          {fixed ? (
            <RowButton label={`取消固定「${name}」`} icon={PinOff} onClick={() => actions.unfix(name)} />
          ) : (
            <RowButton label={`彻底排除「${name}」`} icon={Ban} onClick={() => actions.exclude(name)} />
          )}
        </span>
      )}
    </>
  );
});

const MemberRow = memo(function MemberRow({
  highlighted,
  draggable,
  ...body
}: Parameters<typeof RowBody>[0] & { highlighted: boolean; draggable: boolean }) {
  const { name } = body;
  const { attributes, listeners, setNodeRef, setActivatorNodeRef, transform, transition, isDragging } =
    useSortable({ id: name, disabled: !draggable });
  return (
    <li
      ref={setNodeRef}
      data-member={name}
      style={{ transform: CSS.Transform.toString(transform), transition }}
      className={cn(
        'relative flex min-h-9 items-center gap-2 bg-surface py-1 pl-1.5 pr-2',
        highlighted && 'bg-accent-soft',
        isDragging && 'z-10 rounded-lg shadow-md ring-1 ring-line',
      )}
    >
      {draggable && (
        <button
          type="button"
          ref={setActivatorNodeRef}
          {...attributes}
          {...listeners}
          aria-label={`拖动调整「${name}」的顺序`}
          className="flex size-6 shrink-0 cursor-grab touch-none items-center justify-center rounded text-ink-4 hover:bg-surface-2 hover:text-ink-2 active:cursor-grabbing"
        >
          <GripVertical size={14} />
        </button>
      )}
      <RowBody {...body} />
    </li>
  );
});

const sameNames = (a: string[], b: string[]) =>
  a.length === b.length && a.every((name, index) => name === b[index]);

/**
 * The final members in the exact order they are served, and the only place to
 * reorder them. Positions are always resolved by name in the complete list,
 * never by the visible (searched or collapsed) index.
 */
export function MemberOrderList({
  draft,
  set,
  view,
  kindOf,
  groupNames,
  outdated,
  highlight,
}: {
  draft: Draft;
  set: (patch: Partial<Draft>) => void;
  view: MembersView;
  kindOf: (name: string) => MemberKind;
  groupNames: Set<string>;
  /** The node catalog could not be refreshed: show, but do not edit. */
  outdated: boolean;
  /** Scroll to and mark a member that was just added. */
  highlight: string | null;
}) {
  const [query, setQuery] = useState('');
  const [expanded, setExpanded] = useState(false);
  const [pinRun, setPinRun] = useState<string[]>([]);
  const [epoch, setEpoch] = useState(0);
  const dragging = useRef(false);
  const listRef = useRef<HTMLOListElement>(null);
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 4 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );

  const resolved = view.resolved;
  const members = useMemo(() => (resolved && !resolved.emptied ? resolved.members : []), [resolved]);
  const fixed = useMemo(() => new Set(resolved?.fixedMembers), [resolved]);
  const stale = useMemo(() => staleRecords(draft, view, groupNames), [draft, view, groupNames]);
  const readOnly = outdated || view.external;

  const search = query.trim().toLowerCase();
  const searching = search !== '';
  const entries = useMemo(() => {
    const all = members.map((name, index) => ({ name, position: index + 1 }));
    if (!search) return all;
    return all.filter(({ name }) => {
      const info = describeNode(name);
      return `${name} ${info.label} ${info.zh ?? ''}`.toLowerCase().includes(search);
    });
  }, [members, search]);
  const highlightHidden =
    !searching && !!highlight && members.indexOf(highlight) >= COLLAPSED_ROWS;
  const showAll = expanded || highlightHidden;
  const visible = showAll ? entries : entries.slice(0, COLLAPSED_ROWS);

  // A refresh that changes the list invalidates the drag in progress: remount
  // the drag context so its positions are never applied to other members.
  const lastMembers = useRef(members);
  useLayoutEffect(() => {
    const changed = !sameNames(lastMembers.current, members);
    lastMembers.current = members;
    if (!dragging.current || (!changed && !readOnly)) return;
    dragging.current = false;
    setEpoch((value) => value + 1);
    notify.warn('节点列表刚刚更新，已取消这次拖动');
  }, [members, readOnly]);

  useEffect(() => {
    if (!highlight) return;
    const row = [...(listRef.current?.children ?? [])].find(
      (item) => (item as HTMLElement).dataset.member === highlight,
    );
    row?.scrollIntoView?.({ block: 'nearest' });
  }, [highlight]);

  const reorder = (desired: string[], run: string[] = []) => {
    if (!resolved) return;
    setPinRun(run);
    set({ memberOrder: orderFrom(desired, resolved.baseMembers, draft.memberOrder) });
  };

  const handlers: RowActions = {
    move: (name, step) => {
      const target = members[members.indexOf(name) + step];
      if (target !== undefined) reorder(moveMember(members, name, target));
    },
    pin: (name) => {
      const next = pinMember(members, name, pinRun);
      reorder(next.members, next.run);
      if (searching) notify.success(`已置顶，现在排第 ${next.members.indexOf(name) + 1} 位`);
    },
    exclude: (name) => set({ excludedNodes: [...draft.excludedNodes, name] }),
    unfix: (name) => set(setFixedMembers(draft, draft.proxies.filter((p) => p !== name), view)),
  };
  // Rows get one stable object, so editing one member does not re-render all.
  const latest = useRef(handlers);
  useLayoutEffect(() => {
    latest.current = handlers;
  });
  const move = useCallback<RowActions['move']>((name, step) => latest.current.move(name, step), []);
  const pin = useCallback<RowActions['pin']>((name) => latest.current.pin(name), []);
  const exclude = useCallback<RowActions['exclude']>((name) => latest.current.exclude(name), []);
  const unfix = useCallback<RowActions['unfix']>((name) => latest.current.unfix(name), []);
  const actions = useMemo<RowActions>(
    () => ({ move, pin, exclude, unfix }),
    [move, pin, exclude, unfix],
  );

  const onDragEnd = ({ active, over }: DragEndEvent) => {
    if (!dragging.current) return;
    dragging.current = false;
    if (!over || active.id === over.id) return;
    reorder(moveMember(members, String(active.id), String(over.id)));
  };

  if (!resolved) return null;
  const customized = draft.memberOrder.length > 0;

  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <span className="flex items-center gap-2 text-xs text-ink-3">
          <span>
            最终生效 <span className="tnum font-semibold text-ink">{members.length}</span> 个成员
          </span>
          {customized && <Badge tone="accent">已自定义排序</Badge>}
        </span>
        {customized && !readOnly && (
          <Button
            size="sm"
            variant="ghost"
            icon={RotateCcw}
            onClick={() => {
              setPinRun([]);
              set({ memberOrder: [] });
            }}
          >
            恢复默认顺序
          </Button>
        )}
        <div className="relative ml-auto w-full sm:w-56">
          <Search size={13} className="pointer-events-none absolute left-2.5 top-1/2 z-10 -translate-y-1/2 text-ink-4" />
          <Input
            aria-label="搜索成员"
            value={query}
            placeholder="搜索成员…"
            onChange={(event) => setQuery(event.target.value)}
            className="pl-7"
          />
        </div>
      </div>
      <p className="text-xs text-ink-3">
        {TYPE_HINT[draft.type]}
        {searching && !readOnly && ' 搜索时不能拖动，可以置顶或排除；置顶按点击先后排在最前面。'}
      </p>

      {view.external && (
        <Note tone="info" icon={Info}>
          含外部 proxy-providers，暂不支持组内手动排序与精确排除；下面只列出服务端已知的节点。
        </Note>
      )}
      {!view.external && outdated && (
        <Note tone="warn" icon={AlertTriangle}>
          节点目录没有刷新成功，下面是上一次的列表，暂时只能查看。
        </Note>
      )}
      {resolved.emptied && !view.external && (
        <Note tone="warn" icon={AlertTriangle} title="没有任何成员生效">
          {resolved.matchedNodes.length > 0 ? '匹配的节点已全部被排除。' : '没有节点匹配当前条件。'}
          保存后这个组只会输出 {resolved.members[0]}
          {resolved.members[0] === 'REJECT' ? '，经过它的流量会被拒绝。' : '（空成员兜底）。'}
        </Note>
      )}

      {members.length > 0 && (
        <DataView
          label="最终生效成员"
          summary={`最终生效 ${members.length} 个成员${customized ? '，已自定义排序' : ''}`}
          items={members.map((name, index) => ({ value: name, label: `${index + 1}. ${name}` }))}
        >
          <DndContext
            key={epoch}
            sensors={sensors}
            collisionDetection={closestCenter}
            modifiers={[lockX]}
            onDragStart={() => {
              dragging.current = true;
            }}
            onDragCancel={() => {
              dragging.current = false;
            }}
            onDragEnd={onDragEnd}
          >
            <SortableContext items={visible.map(({ name }) => name)} strategy={verticalListSortingStrategy}>
              <ol
                ref={listRef}
                aria-label="成员顺序"
                className="flex max-h-[420px] flex-col divide-y divide-line overflow-y-auto overflow-x-hidden rounded-lg border border-line"
              >
                {visible.map(({ name, position }) => (
                  <MemberRow
                    key={name}
                    name={name}
                    position={position}
                    total={members.length}
                    kind={kindOf(name)}
                    fixed={fixed.has(name)}
                    isDefault={draft.type === 'select' && position === 1 && members.length > 1}
                    readOnly={readOnly}
                    searching={searching}
                    draggable={!readOnly && !searching}
                    highlighted={highlight === name}
                    actions={actions}
                  />
                ))}
              </ol>
            </SortableContext>
          </DndContext>
        </DataView>
      )}
      {searching && entries.length === 0 && members.length > 0 && (
        <p className="text-xs text-ink-3">没有匹配「{query.trim()}」的成员。</p>
      )}
      {entries.length > COLLAPSED_ROWS && !highlightHidden && (
        <UiButton
          type="button"
          onClick={() => setExpanded((value) => !value)}
          className="self-start text-xs font-medium text-ink-2 hover:text-ink"
        >
          {expanded ? `只看前 ${COLLAPSED_ROWS} 项` : `展开全部 ${entries.length} 项`}
        </UiButton>
      )}

      {draft.excludedNodes.length > 0 && (
        <div className="flex flex-col gap-2 rounded-lg border border-line bg-surface-2/50 p-3">
          <div className="flex items-center justify-between gap-2 text-xs text-ink-3">
            <span>
              已排除 <span className="tnum font-semibold text-ink">{draft.excludedNodes.length}</span> 个节点
            </span>
            {!readOnly && (
              <UiButton
                type="button"
                onClick={() => set({ excludedNodes: [] })}
                className="font-medium text-ink-2 hover:text-ink"
              >
                清空全部排除
              </UiButton>
            )}
          </div>
          <div className="flex max-h-40 flex-wrap gap-1.5 overflow-y-auto">
            {draft.excludedNodes.map((name) => (
              <UiButton
                key={name}
                type="button"
                disabled={readOnly}
                aria-label={`恢复「${name}」`}
                title={stale.has(name) ? `${name}（当前不在节点列表里）` : name}
                onClick={() => set({ excludedNodes: draft.excludedNodes.filter((n) => n !== name) })}
                className={cn(
                  'inline-flex h-6 max-w-[240px] items-center gap-1.5 rounded-full border border-line bg-surface px-2 text-xs text-ink-2 hover:border-line-strong',
                  stale.has(name) && 'border-dashed text-ink-4',
                )}
              >
                <span className="truncate">{name}</span>
                {!readOnly && <X size={11} className="shrink-0" />}
              </UiButton>
            ))}
          </div>
        </div>
      )}
      {stale.size > 0 && (
        <div className="flex flex-wrap items-center gap-2 text-xs text-ink-3">
          <span>有 {stale.size} 条排序或排除记录对应的节点当前不在线，会一直保留，节点恢复后继续生效。</span>
          {!readOnly && (
            <UiButton
              type="button"
              onClick={() => set(dropRecords(draft, stale, resolved.baseMembers))}
              className="font-medium text-ink-2 hover:text-ink"
            >
              清理 {stale.size} 条失效记录
            </UiButton>
          )}
        </div>
      )}
    </div>
  );
}
