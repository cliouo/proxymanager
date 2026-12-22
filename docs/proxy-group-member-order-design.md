# 设计方案：策略组节点手动排序与精确排除（定稿 v2）

> 状态：**定稿（已吸收 Claude & Codex 双评审修订，并确认全部设计选型）**  
> 目标范围：ProxyManager 策略组（`fallback` / `select` / `url-test` / `load-balance`；覆盖 `auto`、`bound`、`manual`、`raw` 成员模式）  
> 核心选型：**方案 A（托管动态组默认服务端展开） + 最小有序前缀存储 + 固定与动态统一排序 + 离线记录手动清理 + `bound` 排空回落 `empty-fallback ?? 'REJECT'`**

---

## 1. 问题背景与根因（已对照 Mihomo v1.19.28 源码证实）

### 1.1 真实问题现场
以 `pool:🇺🇸 mynode_US-Frontier-SS-landing`（类型 `fallback`，成员方式「全部节点 + 筛选」，匹配 216/216 个节点）为例：
- 客户端（Mihomo / FlClash）中的实际顺序是：`DMIT-FieldNotes-Reality`（失败）→ `dmit-zeta-kansas-city-zdy`（194ms）→ `dmit-zeta-kansas-city-zhengjie`（190ms）→ `mynode_*` → `ts-macmini-min` → `🇦🇪` → `🇦🇺` → `🇨🇦` → `🇨🇳 TW-N-住宅-1` → `TW-N-住宅-10` → `TW-N-住宅-2` → … → `🇺🇸`（被压在最末尾）。
- 首节点一挂，`fallback` 永远优先回退到不想使用的 `dmit-zeta-kansas-city-*`，而不是其他美国节点；同类顺序错乱也普遍影响 `select` 地区组与 `single-sub` 绑定组。

### 1.2 四个底层根因
1. **Mihomo 对 `include-all-proxies: true` 强行按名称做 UTF-8 / ASCII 字典序排序**：经核验 Mihomo v1.19.28 `config/config.go:943` 对 `AllProxies` 执行 `slices.Sort`，顶层 `proxies:` 顺序被完全丢弃。英文字母排在国旗 Emoji 之前，`🇺🇸`（`U`）落到最末尾，数字按字符串序（`1, 10, 2`）。
2. **UI 预览与客户端实际顺序割裂**：`web/ui/features/groups/members.tsx` 的 `MatchPreview` 按 `catalog.names` 顺序展示，但客户端执行的是 Mihomo 字典序，所见非所得。
3. **Mihomo 不对「固定成员 + `include-all-proxies`」去重**：`adapter/outboundgroup/parser.go` 将 `AllProxies` 直接追加在显式 `proxies:` 之后且不去重（多段 `filter` 命中多次还会重复追加）。
4. **单节点排除与排序缺失**：节点名常含正则元字符（`[`、`]`、`|` 甚至反引号 `` ` ``），手写 `exclude-filter` 极易出错且污染可读性；`single-sub`（绑定订阅源）模式则完全缺少排除与排序入口。

---

## 2. 产品目标与设计原则

1. **简单直观的手动拖拽**：采用手动拖拽排序（配合列表内搜索 + 快捷置顶 + 键盘上下移），不引入复杂的多层条件梯队 DSL。
2. **不想参与的节点直接排除**：提供一键精确排除，而非“沉底”分级。
3. **所见即所得（WYSIWYG）**：编辑器内展示的成员列表 === 服务端渲染输出的 `proxies:` === 客户端接收的顺序（同时在 UI 如实说明客户端侧记忆/手动固定节点会覆盖默认顺位）。
4. **动态性不退化**：不强迫退化为静态 `manual` 组。上游新增节点自动纳入，下线或临时缺席节点作为软引用被保留、绝不破坏渲染与终检。
5. **严守仓库不变量（`web/AGENTS.md`）**：save-time preflight 无副作用、先检后删不绕过终检、Render Artifact Cache 强依赖失效、链式代理防环、Shadowrocket 兼容且不静默丢配置。

---

## 3. 核心架构决策

### 3.1 渲染策略：托管动态组默认服务端展开（方案 A）

ProxyManager 托管的订阅与聚合节点均由 `web/lib/engine/resolve.ts` 在服务端内联到顶层 `proxies:`。对于**不依赖外部 `proxy-providers`** 的动态策略组，保留 `include-all-proxies: true` 不会增加动态性，反而引入 Mihomo 强行字典序与重复成员缺陷。

#### 展开判定与边界
1. **可展开组判定**：
   - `auto` / `raw` 组（合并模板后）：满足 `group['include-all-proxies'] === true || group['include-all'] === true`，**且不依赖外部代理集**（`!(group.use?.length > 0)` 且 `!(hasProxyProviders && (group['include-all'] === true || group['include-all-providers'] === true))`）。
     - *注意*：`renderProxyGroupsBlock` 需接收当前 `base.yaml` 的 `hasProxyProviders` 布尔值，与 `materializeProxyGroups.ts:77-81` 保持一致（无外部 provider 时不误判跳过）。
   - `bound`（`kind === 'single-sub'`）：原本就在 `applyKindBindings` 展开，直接纳入同一条统一展开与排序管线。
2. **不可展开组（外部 `proxy-providers`）**：
   - 保持原生 `use` / `include-all*` 字段与现有 `excludeChainClonesFromIncludeAll` 防环逻辑不变；
   - 合并模板后若携带非空 `member_order` 或 `excluded_nodes`，在校验阶段明确拒绝（fail-closed）；UI 提示「含外部 proxy-providers，暂不支持组内手动排序与精确排除」。
3. **链式包裹组（chain wrap）与 `manual` 组**：
   - chain wrap 组在 `realizeChainWraps` 中转化为顶层代理节点，不允许携带 `member_order` / `excluded_nodes`；
   - `manual` 组直接按 `proxies` 顺序生效，服务端在切回 `manual` 时自动清空 `member_order` / `excluded_nodes`，引擎对残留值显式忽略。
4. **展开后字段清理与数组隔离**：
   - 展开完成后将结果写入 `map.proxies`，并移除 `include-all-proxies`、`include-all`、`filter`、`exclude-filter`、`exclude-type`、`empty-fallback`（`member_order`、`excluded_nodes` 永远不写入 YAML）。
   - **YAML 别名防坑（硬约束）**：每个组写入 `map.proxies` 必须是**全新数组副本**（禁止像现行 `applyKindBindings` 那样直接复用 `nodesBySub` 共享引用），防止 `yaml.stringify` 生成 `&a1` / `*a1` 别名导致 `devicePatch.ts` 退出快速路径或触发 `Excessive alias count`。
5. **上线行为变化（明确预期）**：
   - 未手调过的 `fallback` 组：默认顺序从 Mihomo ASCII 字典序变为订阅/聚合基准顺序（解决 `DMIT` 抢前、`🇺🇸` 垫底、`1, 10, 2` 错乱）。
   - 未手调过的 `select` 组：客户端按名称记忆用户已选节点，仅对首次加载/无选择记录的客户端改变默认项。
   - `load-balance` 组：一致性哈希按成员下标分布，上线后连接会重新分配一次。
   - **设备专属节点（Tailscale `ts-*`）**：`renderDeviceConfig` 先完成共享渲染再由 `deviceFeatures.ts` / `devicePatch.ts` 注入设备专属 `ts-*`。共享动态组提前展开后，`ts-*` 不再混入共享动态组，仅保留在设备专属策略组中（符合预期，需补设备渲染测试并写入发布说明）。`?materialize=proxy-groups` 保留作为幂等兼容层（不再将后置设备节点补回已展开的共享组）。

---

### 3.2 展开前先校验（P0：严禁绕过终检）

`validateFinalRenderedConfig`（`web/lib/engine/resolve.ts:1775-1808, 2230-2275`）只校验最终 YAML 中仍存在的字段。因此**必须在合并模板后、展开并删除原字段之前**，复用同一校验规则执行完整预检：

1. **筛选正则校验**：校验 `filter` 与 `exclude-filter` 的总长度（≤ 4096）、反引号分段数（≤ 32）、无空段、每段均通过 `compileGoRegex` 编译（通过严格模式匹配，**不把纯空白 `filter` 当作无筛选**，任何 `matchFilter` 错误必须抛出 `ConfigValidationError`，禁止静默当作空集）。
2. **`exclude-type` 校验**：按 `ProxyGroupExcludeTypeSchema` 校验，拒绝历史脏字符串绕过终检变成“什么都没排除”。
3. **`empty-fallback` 校验**：无论本次成员是否为空，只要设置了 `empty-fallback`，就必须校验其目标存在于 `FIXED_BUILTIN_PROXY_NAMES ∪ proxyNames`（拒绝悬空节点或以策略组名伪装）。
4. **固定成员硬引用校验**：在过滤前校验 `group.proxies` 中的每个名字均存在于 `FIXED_BUILTIN_PROXY_NAMES ∪ proxyNames ∪ groupNames`，防止被 `exclude-filter` 筛掉后掩盖无效固定引用。
5. **合并模板后的冲突校验**：拒绝含外部 `proxy-providers` 的组、混合绑定或 chain wrap 携带非空 `member_order` / `excluded_nodes`。

---

### 3.3 统一成员计算纯函数（单一真相源）

抽取无服务端依赖的纯函数模块（如 `web/lib/proxies/groupMembers.ts`），供 `resolve.ts`、`materializeProxyGroups.ts` 和前端 `web/ui/features/groups/` 共同调用，彻底消除三处独立实现漂移。

#### 统一管线步骤
对于任一可展开策略组（合并模板后）：

1. **提取基准候选集**：
   - **`auto` / 可展开 `raw`**：
     - 固定成员 `explicit`：取 `group.proxies`，应用 `exclude-filter` 与 `exclude-type`（遵循 Mihomo 语义；**不受 `excluded_nodes` 影响**）。
     - 动态节点 `dynamic`：取顶层 `proxies:` 顺序名单 → 剔除未显式列于 `group.proxies` 的 `chainCloneNames` → 应用 `filter`、`exclude-filter`、`exclude-type` → 剔除 `excluded_nodes`（精确 `Set.has(name)` 匹配）。
     - 合并去重（固定优先）：`baseMembers = dedup([...explicit, ...dynamic])`。
   - **`bound`（`single-sub`）**：
     - 先验证绑定订阅存在且 `nodesBySub.get(sub.name)` 非空；**源本身缺失或无存活节点时保持现有 fail-closed 报错拒绝**（`resolve.ts:980-994`）。
     - 对 `nodesBySub.get(sub.name)` 应用合并模板后的 `exclude-filter` 与 `exclude-type`，再剔除 `excluded_nodes`，得到 `baseMembers`。
2. **应用软排序**：
   - `ordered = applyMemberOrder(baseMembers, group.member_order)`（见 §3.4）。
3. **空成员 Fail-Closed 处理**：
   - 若 `ordered.length === 0`（包括 `auto` 0 匹配，或 `bound` 源有存活节点但被 `excluded_nodes` / 模板排除光）：
     - 取 `fallbackTarget = group['empty-fallback']`；若设置了且合法（且未被 `excluded_nodes` 排除），输出 `[fallbackTarget]`；否则输出 `['REJECT']`。
     - *说明*：如此既防止上游临时缩容只剩被排除节点时整份订阅崩掉，又确保绝不退化为 Mihomo 的 `COMPATIBLE`；同时前端在保存前给予醒目告警与确认。
4. **渲染期软引用告警**：
   - 若 `excluded_nodes` 中存在未命中当前源候选集的名称，在 `ResolveResult.warnings` 中输出提示（例如「策略组 X 有 N 个排除节点未匹配当前节点，可能已下线或改名」），避免节点改名后悄然回流而不自知。

---

### 3.4 数据模型与「最小有序前缀」存储

#### Schema 扩展（`web/schemas/proxyGroup.ts`）
在 `ProxyGroupSchema`、`ProxyGroupCreateSchema`、`ProxyGroupUpdateSchema` 中新增两个托管元数据字段（不加入 `TEMPLATE_MERGE_FIELDS`，不输出至 YAML）：

```ts
/**
 * 组内最终成员的软排序偏好（最小有序前缀）。
 * 渲染时命中项按此顺序排前，离线/未命中项安全忽略，其余新/未动节点按基准顺序排后。
 */
member_order: z.array(z.string().min(1)).max(5000).optional(),

/**
 * 动态/绑定来源中按精确节点名排除的软列表（不影响固定成员 proxies）。
 */
excluded_nodes: z.array(z.string().min(1)).max(5000).optional(),
```

- `ProxyGroupUpdateSchema` 中两者均接受 `.nullable().optional()`（传 `null` 删除键，恢复默认）。
- 写入前服务端统一做去重规范化（保留首次出现顺序）；若成员总数超过 5000，前端对超出上限的拖拽保存给出明确提示。

#### 渲染合并算法（`applyMemberOrder`）
```ts
export function applyMemberOrder(
  baseMembers: readonly string[],
  memberOrder: readonly string[] | undefined,
): string[] {
  if (!memberOrder || memberOrder.length === 0) return [...baseMembers];
  const available = new Set(baseMembers);
  const ordered: string[] = [];
  const seen = new Set<string>();
  for (const name of memberOrder) {
    if (available.has(name) && !seen.has(name)) {
      ordered.push(name);
      seen.add(name);
    }
  }
  for (const name of baseMembers) {
    if (!seen.has(name)) {
      ordered.push(name);
      seen.add(name);
    }
  }
  return ordered;
}
```

#### 写入规范化：「最小有序前缀」算法（`computeMinimalOrderPrefix`）
在 UI 发生拖拽/置顶后，先将离线槽位合并回目标完整序 `desiredWithOffline`，再裁剪掉尾部**已经按 `baseline` 下标严格递增且不含任何离线保留项**的最长后缀：

1. 设 `baseIndex = new Map(baseline.map((name, i) => [name, i]))`。
2. 从 `desiredWithOffline` 末尾向前扫描，找到最靠左的位置 `cut`，使得 `desiredWithOffline[cut..end]` 满足：
   - 每一项都在 `baseIndex` 中（不是离线保留项）；
   - 相邻两项的 `baseIndex` 严格递增；
   - 且所有“位于 `cut` 之后未出现在前缀中的 `baseline` 项”按 `baseIndex` 排列恰好等于 `desiredWithOffline[cut..end]`。
3. 仅存储 `desiredWithOffline.slice(0, cut)`（若 `cut === 0`，直接存 `null` 恢复默认）。

**效果**：
- 渲染输出与存储全量快照 **100% 逐项等价**；
- 216 个节点里置顶 1 个 → `member_order` 长度仅为 **1**，其余 215 个继续跟随全局顺序，新节点按正常位置融入；
- 把第 1 项拖到第 5 项 → 仅存 **4 个名字**；
- 把某项拖到最底部 → 存储至该项之前的前缀（符合用户将该项压到最后的意图）；
- 极大降低单个策略组 JSON 体积，避免触发命名工作台 64 KB 撤销快照上限。

#### 离线记录保留策略（永不自动清理）
- **任何保存或拖拽操作都不得自动删除当前不存在于 `baseMembers` 中的 `member_order` / `excluded_nodes` 条目**（防止上游临时波动、聚合成员跳过、正则写错瞬间误删用户记录）。
- 拖拽时将离线条目附着在它原本紧邻的前驱之后保留相对槽位；前缀裁剪至少保留到最后一个离线条目。
- 仅当节点目录加载成功且无渲染错误时，在 UI 提供显式的手动按钮「清理 N 条失效记录」。

---

### 3.5 Shadowrocket 与缓存兼容

1. **`?format=shadowrocket`（`.conf` 导出）**：
   - 在 `ResolveOptions` → `RenderProfileOptions` → `renderProfileSnapshot`（`web/lib/engine/renderCache.ts`）贯通 `materializeDynamicGroups?: boolean`（默认 `true`）。
   - `/api/sub/[token]/[profile]?format=shadowrocket` 传入 `materializeDynamicGroups: false`：
     - **未配置 `member_order` 且未配置 `excluded_nodes` 的组**：保持原生 `include-all-proxies: true` + `filter`，兼容现有 `.conf` 的 `ProxyManager-Nodes, use=true, policy-regex-filter=...`。
     - **配置了 `member_order` 或 `excluded_nodes` 的组**：即便 `materializeDynamicGroups === false`，仍按统一管线展开为显式有序 `proxies:`，交由 `renderShadowrocket`（`web/lib/proxies/shadowrocket.ts`）既有校验把关——可导出则保留顺序与排除，不支持（含非 Base64 URI 节点、特殊分隔符或 `fallback` 类型）直接明确返回 **422**，绝不向 YAML 泄露元数据，也绝不静默忽略配置。
   - 设备路由 `/api/sub/[token]/[profile]/[device]` 继续清晰区分 `client=shadowrocket` / `strict=1` / `materialize=proxy-groups`。
2. **Render Artifact Cache**：
   - 递增 `web/lib/repos/renderArtifactRepo.ts` 的 `ARTIFACT_SCHEMA_VERSION`（`1` → `2`），保护无部署 ID 环境并让旧未展开缓存自动 miss；
   - **不**递增 `FETCH_CACHE_EPOCH`（上游订阅节点解析本身未变）；
   - 保持 `web/AGENTS.md` 全部门禁（`guardSubToken` 优先、`Cache-Control: no-store`、`?noCache=1` 绕过、`DISABLE_RENDER_ARTIFACT_CACHE=1` 熔断、强 ETag 304）。

---

### 3.6 跨模块联动与并发/审计修正

1. **Naming Workbench 节点批量改名**：
   - 迁移逻辑落在 `web/lib/services/namingCandidateService.ts` 与 `web/lib/proxies/namingCandidates.ts`（纳入全消费者预检与逆操作），**不**阻断命名：
     - `member_order` 与 `excluded_nodes` 作为软引用独立处理，不走硬引用的 `blocked` 判定；
     - 按每配置身份构建 `Map<oldName, newName>` 做**一次性替换**（避免 `01→02, 02→03` 循环串名）；
     - 同步处理全局/跨配置授权与 `namingCasRepo.ts` 64 KB 撤销快照上限的单元测试及超限提示。
   - `web/lib/services/nodeReferenceService.ts`：不将软引用作为悬空阻断项。
2. **策略组重命名级联（`web/lib/services/proxyGroupService.ts`）**：
   - `planCascadeRename` 同步用一次性替换更新其他组 `member_order` 中引用的旧策略组名；
   - 服务端规范化：切换到 `manual` 或更换 `bound_subscription_id` 时清空 `member_order` 与 `excluded_nodes`。
3. **链式代理场景（`web/lib/scenarios/chained-proxy/scenario.ts`）**：
   - `update-smart-pool` 保留用户的 `member_order` 与 `excluded_nodes`；
   - 删除链式池的 `SmartPoolSnapshot` 补全 `member_order`、`excluded_nodes`、`exclude-filter`（向后兼容历史事件），保证撤销删除后不丢排序与排除。
4. **单组 PATCH 并发保护与 OpenAPI**：
   - 更正初版误述：现有 `PATCH /api/v1/proxy-groups/[id]` 走 `preflightAndCommitProfileChanges`，具备预检与 config-version CAS，但不含自动审计/撤销。本次为 PATCH 补充可选 `expectedVersion` 并发保护（版本冲突返回 **412**，防止多标签页后写覆盖先写）；
   - 在 `web/lib/openapi/registry.ts` 补齐单组 PATCH 契约与新字段 Schema。

---

## 4. 前端交互设计

核心改造文件：`web/ui/features/groups/{model,members,editor}.tsx`、`web/ui/data/types.ts`。

### 4.1 表单状态与真值对齐
- `Draft`、`toDraft`、`draftToApi`、`createBody`（复制为新组）与 **`NULLABLE` 集合**（`model.ts:231-257`）全部补齐 `member_order` 与 `excluded_nodes`。
- 预览输入通过共享纯函数 `resolveGroupMembers` 计算：**先剔除链式克隆节点、合并所选模板继承字段**，确保编辑器看到的列表与 `/api/sub` 输出逐项一致。
- 目录加载失败或存在渲染错误时，列表进入只读态，禁止在空列表上拖拽或清理离线记录；后台数据刷新时安全中止进行中的拖拽。

### 4.2 单一可排序「最终生效成员列表」（`auto` & `bound`）
1. **统一单一排序入口**：
   - `auto` 模式仅保留**一个**可拖拽列表——即「最终生效成员列表」。原「固定成员」区简化为仅负责添加/移除固定成员（新增固定成员后自动滚动并高亮其在列表中的位置），删除互相矛盾的双重排序。
   - 双来源清晰区分操作：对固定成员显示 `固定` 标签及「取消固定」；对动态节点显示「排除」（加入 `excluded_nodes`）；若某节点同时被手动固定又被动态命中，先提供「取消固定」，不误把动态排除与取消固定混为一谈。
2. **工具条与搜索**：
   - 头部显示：`最终生效 N 个成员` + 若 `member_order` 非空显示「已自定义排序」徽章与「恢复默认顺序」按钮 + 实时搜索框。
   - **搜索态保护**：输入关键词时禁用拖拽手柄，保留「置顶」与「排除」按钮；「置顶」始终作用于完整未过滤列表，连续置顶 A、B 时按点击顺序依次排在本次置顶区（A 在 1 位、B 在 2 位），符合直觉并给出轻提示。
3. **长列表与无障碍/AI 可用性**：
   - 列表置于固定最大高度滚动容器（如 `max-h-[420px] overflow-y-auto`），默认展示前 60 项 + 底部「展开全部 N 项」；`arrayMove` 始终按成员名称在完整列表计算位置，不使用可见下标。
   - 行组件 `React.memo` 包装避免 200+ 行拖动卡顿。
   - 保留 `KeyboardSensor`，每行提供「上移 / 下移 / 置顶 / 排除」带明确 `aria-label` 的按钮（兼顾键盘、触屏与站内 ui-sdk AI 助手），并用 `DataView` 暴露完整有序成员。
4. **已排除节点与离线记录区**：
   - `excluded_nodes` 非空时在列表下方紧凑展示「已排除 N 个节点」可恢复 Chip 列表 + 「清空全部排除」。
   - 若存在离线/未命中条目，仅显示轻量提示与手动「清理 N 条失效记录」按钮（目录正常加载时可用）。
5. **类型化提示与过时文案修正**：
   - `fallback`：提示按顺位从上到下回退，同时说明「若在客户端里手动固定过某个节点，客户端会优先用它直到失效」。
   - `select`：第 1 项标 `默认`，说明「仅对没有本地选择记忆的客户端生效」。
   - `url-test` / `load-balance`：弱化排序提示，突出「排除」能力。
   - 同步修正 `members.tsx:355`（0 匹配实际兜底 `REJECT` 而非校验失败）和 `members.tsx:632`（固定成员顺序说明）。

---

## 5. 分期实施与验收矩阵

### 实施阶段
1. **Phase 1 — 纯函数 + Schema + 引擎展开 + 缓存**
   - 新增 `web/lib/proxies/groupMembers.ts`（统一展开、排除、`applyMemberOrder`、`computeMinimalOrderPrefix`）；
   - 扩展 `web/schemas/proxyGroup.ts`；
   - 改造 `web/lib/engine/resolve.ts`（先校验后展开、数组拷贝隔离、Shadowrocket 开关、链式防环兼容、渲染告警）与 `renderCache.ts`、`materializeProxyGroups.ts`、`shadowrocket.ts`；
   - 递增 `ARTIFACT_SCHEMA_VERSION` 至 `2`。
2. **Phase 2 — 服务层与跨模块联动**
   - `proxyGroupService.ts`（级联改名同步 `member_order`、切模式/换源清空、`expectedVersion` 412）；
   - `namingCandidateService.ts` / `namingCandidates.ts`（软引用不阻断 + 一次性 Map 替换 + 64 KB 快照边界测试）；
   - `chained-proxy/scenario.ts`（删除快照补全与兼容）；
   - OpenAPI registry 补齐。
3. **Phase 3 — 前端 UI 与回归测试**
   - 改造 `web/ui/features/groups/{model,members,editor}.tsx` 与 `types.ts`；
   - 适配受方案 A 影响的既有引擎测试（保留原防环、`` $` `` 安全替换、显式克隆去重覆盖），新增全链路单测与 E2E。

### 最小必须验收用例
1. **默认序修复**：顶层顺序为 `🇺🇸`、`DMIT` 时，未配置 `member_order` 的 `fallback` 输出同样顺序，不再被 Mihomo 字典序打乱。
2. **最小有序前缀**：216 节点组置顶 1 个节点后，`member_order.length === 1`；调整全局顺序后其余 215 个节点自动跟随。
3. **离线容错与不误删**：节点临时下线再恢复，其 `member_order` 相对位置与 `excluded_nodes` 排除均保持有效。
4. **展开前校验不绕过**：非法/超 32 段 `filter`、纯空白 `filter`、非法 `exclude-type`、悬空或组名 `empty-fallback`、外部 provider 组携带排序偏好均在保存/渲染期被拒绝。
5. **无 YAML 别名回归**：两个组绑定同一订阅源或命中相同节点集，渲染输出不含 `&a1` / `*a1` 别名。
6. **命名迁移安全**：连续重命名 `01→02, 02→03` 一次性 Map 替换不串名；含失效记录时命名不被阻断；验证 64 KB 撤销快照边界。
7. **设备层行为**：启用 Tailscale 的设备，共享动态组不再混入 `ts-*`，`ts-*` 仅出现在专属组，设备快速路径与终检正常通过。
8. **Shadowrocket 契约**：`?format=shadowrocket` 对未自定义组保持动态；对自定义排序/排除组展开导出或明确返回 422，绝不静默忽略。
9. **前后端 1:1 WYSIWYG**：含模板继承、链式克隆、固定成员、排除与排序的复杂组，前端列表与 `/api/sub` 输出逐项一致。
10. **并发与缓存门禁**：单组 PATCH 传旧 `expectedVersion` 返回 412；`ARTIFACT_SCHEMA_VERSION` 升级后旧缓存 miss、`AGENTS.md` 架构测试全绿。

---

## 附：实现记录

以下是实现时对定稿细节的明确或微调：

- **校验先于展开**：只含空白的 `filter` / `exclude-filter` 视为无效并拒绝，不当作“没有筛选”。错误路径形如 `proxy-groups[0].filter`。
- **成员来源变更**：切到 `manual` 必清空两个字段；改 `bound_subscription_id` 时，若同一请求给出了新来源的值则保留该值，否则清空。空数组不落库。
- **`expectedVersion`** 放在 PATCH 请求体，提前比对，不一致返回 412。界面遇到 412 时重新拉取：该组未变则自动重试一次，已变则提示冲突。
- **命名迁移**：软引用不进入 `references`，不影响 `blocked`。没有对应新名字的记录会保留；但如果新名字恰好被另一个节点占用，则丢弃该记录，避免误伤。显式成员引用也改为一次性映射，不再级联。
- **64 KB 撤销快照**：超限时整体拒绝（422）、不写入任何内容，并提示有多少个策略组带自定义排序或排除。
- **智能前置池**：删除快照新增 `excludeFilter`（`null` 表示原本没有）、`memberOrder`、`excludedNodes`；旧事件缺少这些键时沿用默认的落地节点排除。
- **外部 proxy-providers**：预览接口新增 `has_proxy_providers`，界面据此只读展示。
- **`include-all` 与来源绑定混用**的历史组不允许携带两个偏好字段。
