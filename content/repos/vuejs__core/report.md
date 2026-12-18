# vuejs/core 源码导读

> 渐进式 Web UI 框架 Vue 3 的核心 Monorepo 仓库，集成了基于双向链表的细粒度响应式系统、编译期优化的模板编译器与跨平台虚拟 DOM 运行时。

- **主语言**：TypeScript
- **领域**：前端与 UI
- **阅读难度**：深入
- **核心入口**：`packages/vue/src/index.ts`, `packages/reactivity/src/dep.ts`, `packages/reactivity/src/effect.ts`, `packages/runtime-core/src/renderer.ts`, `packages/runtime-core/src/scheduler.ts`, `packages/runtime-core/src/vnode.ts`, `packages/compiler-core/src/compile.ts`
- **同类竞品**：`facebook/react`, `sveltejs/svelte`, `solidjs/solid`, `preactjs/preact`
- **生成信息**：由 `google/gemini-4-hydrogen` 基于 commit `b1b5fc9` 生成于 2026-12-18

## 1. 一句话定位与走红背景

`vuejs/core` 是 Vue 3 的官方核心仓库，定位为一个**渐进式、可增量接入的现代 Web UI 框架**。它通过 Monorepo 组织了响应式内核、平台无关虚拟 DOM 运行时、DOM 宿主适配层以及多阶段模板编译器，既支持以单文件组件（SFC）为核心的完整工程化开发，也允许仅引入 `@vue/reactivity` 或纯运行时包进行轻量集成。

### 走红背景与社区现状
根据仓库元数据，`vuejs/core` 创建于 2018 年 6 月（Vue 3.0 架构重写起点），目前已累计获得 **55,235 Stars** 与 **9,333 Forks**（当前版本 `v3.5.48`）。其广泛流行主要源于以下技术演进：
- **组合式 API（Composition API）与 TypeScript 原生支持**：代码库 94% 为 TypeScript 编写，解决了大型应用中逻辑复用与类型推导的痛点。
- **编译时与运行时协同优化**：通过 `compiler-core` 在编译期生成 `PatchFlags` 与 `Block Tree` 信息，使运行时 `renderer` 能够跳过静态节点比对，兼顾虚拟 DOM 的灵活性与接近原生命令式更新的性能。
- **持续演进的响应式性能**：在 3.5 版本中对响应式依赖追踪进行了底层重构，引入双向链表 `Link` 与全局版本号 `globalVersion`，进一步降低了内存占用并提升了 `computed` 与深层响应式对象的计算效率。

## 2. 核心架构图

`vuejs/core` 采用经典的 **Monorepo 分层架构**，将响应式系统、平台无关运行时、DOM 宿主适配与模板编译器解耦为独立子包，并通过 `packages/vue` 聚合对外暴露完整构建（Full Build）或纯运行时构建（Runtime-only）。

### 核心子包与职责边界
1. **响应式内核 (`packages/reactivity`)**：完全独立于 UI 层。Vue 3.5 引入了基于双向链表节点 `Link` 与全局版本号 `globalVersion` 的依赖追踪模型（见 [`packages/reactivity/src/dep.ts#L19-L62`](https://github.com/vuejs/core/blob/b1b5fc9b9b53c2e53c9da1867363bb21c9a9a951/packages/reactivity/src/dep.ts#L19-L62)），替代了早期基于 `Set` 的集合管理，大幅降低内存分配与依赖清理开销。
2. **编译管线 (`packages/compiler-core` & `packages/compiler-dom`)**：通过 `baseCompile` 执行标准的“词法/语法解析（`baseParse`）→ AST 转换（`transform`）→ 代码生成（`generate`）”三段式管线（[`packages/compiler-core/src/compile.ts#L67-L122`](https://github.com/vuejs/core/blob/b1b5fc9b9b53c2e53c9da1867363bb21c9a9a951/packages/compiler-core/src/compile.ts#L67-L122)）。在转换阶段引入静态提升、事件缓存与 `PatchFlags` 标记，为运行时提供靶向更新依据。
3. **平台无关运行时 (`packages/runtime-core`)**：实现 `VNode` 与 `Block Tree` 机制（[`packages/runtime-core/src/vnode.ts#L272-L324`](https://github.com/vuejs/core/blob/b1b5fc9b9b53c2e53c9da1867363bb21c9a9a951/packages/runtime-core/src/vnode.ts#L272-L324)）、基于 `baseCreateRenderer` 的虚拟 DOM `patch` 引擎（[`packages/runtime-core/src/renderer.ts#L353-L515`](https://github.com/vuejs/core/blob/b1b5fc9b9b53c2e53c9da1867363bb21c9a9a951/packages/runtime-core/src/renderer.ts#L353-L515)）以及微任务异步调度器 `scheduler.ts`。
4. **宿主适配与聚合入口 (`packages/runtime-dom` & `packages/vue`)**：`runtime-dom` 注入浏览器 DOM 操作原语；`packages/vue/src/index.ts` 通过 `registerRuntimeCompiler(compileToFunction)` 将运行时编译器注册到 `runtime-core`，从而支持浏览器端直接编译 `template` 字符串（[`packages/vue/src/index.ts#L30-L104`](https://github.com/vuejs/core/blob/b1b5fc9b9b53c2e53c9da1867363bb21c9a9a951/packages/vue/src/index.ts#L30-L104)）。

### 核心数据流与渲染架构

```mermaid
flowchart TD
    Tpl["Template 模板"] --> Parse["baseParse 解析为 AST"]
    Parse --> Transform["transform 执行节点与指令转换"]
    Transform --> Codegen["generate 生成渲染函数代码"]
    Codegen --> RenderFn["Render Function 渲染函数"]

    State["响应式状态 Reactive / Ref"] -->|"track 建立双向 Link"| Dep["Dep 依赖节点"]
    Dep -->|"trigger 递增 version 并 notify"| Effect["ReactiveEffect"]
    Effect -->|"queueJob 入队去重"| Scheduler["微任务调度器 flushJobs"]
    Scheduler -->|"按组件 id 升序执行"| RenderFn

    RenderFn -->|"openBlock / createElementBlock"| BlockTree["VNode 与 dynamicChildren"]
    BlockTree -->|"patch 靶向对比"| Renderer["baseCreateRenderer"]
    Renderer -->|"hostInsert / hostPatchProp"| DOM["真实 DOM / 宿主环境"]
```

## 3. 源码阅读路线

### Step 1：完整构建入口与运行时编译注册

从完整构建入口 `packages/vue/src/index.ts` 起步，理解 Vue 如何将运行时编译器 `compileToFunction` 通过 `registerRuntimeCompiler` 注入 `@vue/runtime-dom`，实现字符串模板到可执行 `RenderFunction` 的动态编译与缓存。

**源码定位**：[`packages/vue/src/index.ts#L30-L107`](https://github.com/vuejs/core/blob/b1b5fc9b9b53c2e53c9da1867363bb21c9a9a951/packages/vue/src/index.ts#L30-L107)（`compileToFunction`）

### Step 2：模板编译三段式管线

进入 `baseCompile`，观察模板如何依次经过 `baseParse` 解析、`getBaseTransformPreset` 提供的节点/指令转换插件（如 `transformIf`、`transformFor`、`transformElement`）以及 `generate` 代码生成阶段，输出带有优化标记的渲染函数。

**源码定位**：[`packages/compiler-core/src/compile.ts#L32-L122`](https://github.com/vuejs/core/blob/b1b5fc9b9b53c2e53c9da1867363bb21c9a9a951/packages/compiler-core/src/compile.ts#L32-L122)（`getBaseTransformPreset`）

### Step 3：响应式双向链表追踪与触发机制

深入响应式核心：`ReactiveEffect.run` 执行前会通过 `prepareDeps` 重置链表版本并切换 `activeSub`；属性读取时 `Dep.track` 将 `Link` 节点挂入订阅者双向链表；状态变更时 `Dep.trigger` 递增 `version` 与 `globalVersion` 并批量通知下游。

**源码定位**：[`packages/reactivity/src/dep.ts#L67-L171`](https://github.com/vuejs/core/blob/b1b5fc9b9b53c2e53c9da1867363bb21c9a9a951/packages/reactivity/src/dep.ts#L67-L171)（`Dep`）；[`packages/reactivity/src/effect.ts#L87-L192`](https://github.com/vuejs/core/blob/b1b5fc9b9b53c2e53c9da1867363bb21c9a9a951/packages/reactivity/src/effect.ts#L87-L192)（`ReactiveEffect`）

### Step 4：微任务调度与任务队列去重

查看异步批处理调度器：当组件渲染副作用被触发时，通过 `queueJob` 利用 `SchedulerJobFlags.QUEUED` 去重，并按组件 `id` 顺序入队；`queueFlush` 将 `flushJobs` 推入微任务队列，配合 `nextTick` 暴露异步更新完成后的回调时机。

**源码定位**：[`packages/runtime-core/src/scheduler.ts#L67-L134`](https://github.com/vuejs/core/blob/b1b5fc9b9b53c2e53c9da1867363bb21c9a9a951/packages/runtime-core/src/scheduler.ts#L67-L134)（`nextTick`）；[`packages/runtime-core/src/scheduler.ts#L110-L128`](https://github.com/vuejs/core/blob/b1b5fc9b9b53c2e53c9da1867363bb21c9a9a951/packages/runtime-core/src/scheduler.ts#L110-L128)（`queueJob`）

### Step 5：Block Tree 构建与 Renderer Patch 分发

最后阅读虚拟 DOM 与渲染引擎：渲染函数执行时通过 `openBlock` 与 `createElementBlock` 收集动态子节点到 `dynamicChildren`；`baseCreateRenderer` 中的 `patch` 根据 `VNode` 的 `type` 与 `shapeFlag` 分发至元素、组件、Fragment、Teleport 或 Suspense 处理分支，并在 `optimized` 模式下直达动态节点。

**源码定位**：[`packages/runtime-core/src/vnode.ts#L272-L374`](https://github.com/vuejs/core/blob/b1b5fc9b9b53c2e53c9da1867363bb21c9a9a951/packages/runtime-core/src/vnode.ts#L272-L374)（`openBlock`）；[`packages/runtime-core/src/renderer.ts#L385-L515`](https://github.com/vuejs/core/blob/b1b5fc9b9b53c2e53c9da1867363bb21c9a9a951/packages/runtime-core/src/renderer.ts#L385-L515)（`patch`）

## 4. 3 个值得借鉴的工程亮点

### 亮点 1：基于双向链表与版本计数、复用 `Link` 节点的依赖追踪

Vue 3.5 重构了响应式依赖存储结构，引入 `Link` 作为 `Dep` 与 `Subscriber` 之间的双向链表节点。每次 `ReactiveEffect` 运行前将旧链表节点 `version` 置为 `-1`，执行期间通过 `Dep.track` 复用并同步 `version`，未命中者则在结束后统一清理，既消除了 `Set` 频繁增删的 GC 压力，又保证了依赖遍历顺序的稳定性。

**源码定位**：[`packages/reactivity/src/dep.ts#L32-L165`](https://github.com/vuejs/core/blob/b1b5fc9b9b53c2e53c9da1867363bb21c9a9a951/packages/reactivity/src/dep.ts#L32-L165)（`Link`）；[`packages/reactivity/src/dep.ts#L167-L171`](https://github.com/vuejs/core/blob/b1b5fc9b9b53c2e53c9da1867363bb21c9a9a951/packages/reactivity/src/dep.ts#L167-L171)（`trigger`）

### 亮点 2：位掩码去重与二分有序插入的微任务调度器

调度任务以组件递增的 `uid` 作为 `id`（由 renderer 在 `setupRenderEffect` 中设置），并带有位掩码 `SchedulerJobFlags`。`queueJob` 优先走尾部追加快路径，否则用二分查找 `findInsertionIndex` 按 `id` 升序插入，确保父组件永远先于子组件更新，且同一组件的 `PRE` 前置监听回调紧邻其更新任务之前执行，避免父组件卸载子组件后的无效计算。

**源码定位**：[`packages/runtime-core/src/scheduler.ts#L89-L128`](https://github.com/vuejs/core/blob/b1b5fc9b9b53c2e53c9da1867363bb21c9a9a951/packages/runtime-core/src/scheduler.ts#L89-L128)（`findInsertionIndex`）；[`packages/runtime-core/src/scheduler.ts#L158-L194`](https://github.com/vuejs/core/blob/b1b5fc9b9b53c2e53c9da1867363bb21c9a9a951/packages/runtime-core/src/scheduler.ts#L158-L194)（`flushPreFlushCbs`）

### 亮点 3：编译期与运行时协同的 Block Tree 靶向更新

编译器与运行时协同构建了 Block Tree 机制：模板中的动态区块通过 `openBlock()` 与 `createElementBlock()` 收集内部所有带 `PatchFlags` 的动态后代节点至 `dynamicChildren` 数组。运行时 `patch` 在 `optimized` 模式下只需线性遍历 `dynamicChildren`，彻底绕过深层静态子树的递归 Diff。

**源码定位**：[`packages/runtime-core/src/vnode.ts#L272-L348`](https://github.com/vuejs/core/blob/b1b5fc9b9b53c2e53c9da1867363bb21c9a9a951/packages/runtime-core/src/vnode.ts#L272-L348)（`openBlock`）；[`packages/runtime-core/src/renderer.ts#L385-L423`](https://github.com/vuejs/core/blob/b1b5fc9b9b53c2e53c9da1867363bb21c9a9a951/packages/runtime-core/src/renderer.ts#L385-L423)（`patch`）

## 5. 选型边界与同类对比

在现代 Web 前端框架生态中，不同项目在“编译期静态分析”与“运行时调度粒度”上做出了差异化权衡：

- **`vuejs/core` vs `facebook/react`**：
  - React 采用自顶向下的 Fiber 架构与不可变数据流，组件状态变更后通常需要重新执行组件函数并结合时间切片调度渲染子树；Vue 3 则依托 Proxy 细粒度追踪（`Dep` 与 `Link`）精确锁定受影响的组件，再配合编译期生成的 `Block Tree` 与 `dynamicChildren` 跳过静态节点比对（[`packages/runtime-core/src/vnode.ts#L312-L348`](https://github.com/vuejs/core/blob/b1b5fc9b9b53c2e53c9da1867363bb21c9a9a951/packages/runtime-core/src/vnode.ts#L312-L348)），在常见模板场景下无需手动优化即可获得较低的更新开销。
  - 选型建议：偏好 JSX 生态、函数式不可变数据流与庞大第三方组件库时可选择 React；追求渐进式接入、单文件组件（SFC）开发体验以及编译期自动优化时，`vuejs/core` 更具优势。
- **`vuejs/core` vs `sveltejs/svelte`**：
  - Svelte 偏向“重编译、无虚拟 DOM”路线，将响应式依赖与 DOM 更新直接编译为命令式代码；Vue 3 则保留了轻量级虚拟 DOM 与 `baseCreateRenderer` 抽象层（[`packages/runtime-core/src/renderer.ts#L353-L381`](https://github.com/vuejs/core/blob/b1b5fc9b9b53c2e53c9da1867363bb21c9a9a951/packages/runtime-core/src/renderer.ts#L353-L381)），在获得跨平台渲染器（如 Canvas、小程序、SSR Hydration）扩展能力与 JSX/渲染函数灵活性的同时，通过 `PatchFlags` 缩小与无虚拟 DOM 方案的性能差距。
- **`vuejs/core` vs `solidjs/solid`**：
  - SolidJS 使用细粒度 Signal 直接驱动真实 DOM 节点更新，不创建组件级虚拟 DOM 树，更新粒度极细但组件函数仅执行一次（无传统意义上的组件重渲染心智模型）；Vue 3 的 `ReactiveEffect` 粒度在组件渲染函数级别（配合 `computed` 与 `watch`），在保持组件状态心智直观的同时，通过 `scheduler.ts` 的 `queueJob` 合并同一微任务内的多次状态变更（[`packages/runtime-core/src/scheduler.ts#L110-L134`](https://github.com/vuejs/core/blob/b1b5fc9b9b53c2e53c9da1867363bb21c9a9a951/packages/runtime-core/src/scheduler.ts#L110-L134)）。
- **`vuejs/core` vs `preactjs/preact`**：
  - Preact 主打极致的包体积与 React API 兼容，其官方独立包 `@preact/signals` 方案也借鉴了细粒度响应式思路；若团队需要最小化运行时体积且沿用 React 习惯可考虑 Preact，而需要官方配套的路由（Vue Router）/状态（Pinia）、SSR 与模板编译优化时，以 `vuejs/core` 为核心的 Vue 生态整体工程链路更完备。
