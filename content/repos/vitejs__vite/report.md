# vitejs/vite 源码导读

> 基于原生 ESM 按需编译开发服务器与 Rolldown 生产打包器的下一代前端多环境构建工具链。

- **主语言**：TypeScript
- **领域**：构建与包管理
- **阅读难度**：深入
- **核心入口**：`packages/vite/src/node/index.ts`, `packages/vite/src/node/cli.ts`, `packages/vite/src/node/server/index.ts`, `packages/vite/src/node/server/environment.ts`, `packages/vite/src/node/server/transformRequest.ts`, `packages/vite/src/node/server/hmr.ts`, `packages/vite/src/node/build.ts`
- **同类竞品**：`webpack/webpack`, `web-infra-dev/rspack`, `parcel-bundler/parcel`, `rolldown/rolldown`
- **生成信息**：由 `google/gemini-4-hydrogen` 基于 commit `e89f649` 生成于 2026-12-18

## 1. 一句话定位与走红背景

**Vite**（`vitejs/vite`）是面向现代 Web 项目的下一代前端构建工具链，核心由两部分组成：开发阶段基于浏览器原生 ES 模块（ESM）提供毫秒级冷启动与极速热模块替换（HMR）的开发服务器；生产阶段基于 **Rolldown** 打包输出高度优化的静态资源，并通过 **Environment API** 支持客户端、SSR 及自定义运行时等多环境构建。

### 走红背景与现状

- **痛点切入**：在传统打包器（如 Webpack）主导的时期，大型项目在开发启动前必须完成全量依赖与源码打包，导致冷启动和热更新随项目体积线性变慢。Vite 利用现代浏览器对原生 ESM 的支持以及预构建机制打破了这一瓶颈，使开发服务器启动时间与项目规模解耦。
- **社区规模**：项目创建于 2020 年 4 月，截至当前仓库元数据已获得 **84,535 Stars** 与 **9,373 Forks**，最新已演进至 **v8.4.4** 版本，成为 Vue、React、Svelte、Nuxt、Astro 等众多主流前端框架与元框架的底层构建底座。

## 2. 核心架构图

Vite 在架构上采用“**开发态按需编译 + 生产态统一打包**”的双引擎设计，并在 Vite 6+ 到 Vite 8 的演进中围绕 **Environment API** 完成了多运行时抽象，同时将生产打包器与 AST 解析、转换、压缩（导入分析仍使用 `es-module-lexer`）切换至基于 Rust 的 **Rolldown** 与 **Oxc**。

### 核心架构分层

1. **入口与配置层**：`cli.ts` 基于 `cac` 解析命令行参数，公共 API 由 `packages/vite/src/node/index.ts` 导出，包括 `createServer`、`build`、`createBuilder` 以及从 `rolldown/utils` 直接导出的 `parse`、`minify`、`Visitor` 等底层工具 [`packages/vite/src/node/index.ts#L10-L40`](https://github.com/vitejs/vite/blob/e89f649086e1fe3b5a8fa73185bffafdae01ed41/packages/vite/src/node/index.ts#L10-L40)。
2. **多环境抽象层（Environment API）**：在开发态，`_createServer` 不再将模块图和插件容器硬编码在单一的 `ViteDevServer` 上，而是初始化 `environments` 映射表（如 `client`、`ssr` 及自定义运行时），每个环境对应一个独立的 `DevEnvironment` 实例，各自持有独立的 `EnvironmentModuleGraph`、`EnvironmentPluginContainer` 和 `NormalizedHotChannel` [`packages/vite/src/node/server/index.ts#L616-L624`](https://github.com/vitejs/vite/blob/e89f649086e1fe3b5a8fa73185bffafdae01ed41/packages/vite/src/node/server/index.ts#L616-L624) [`packages/vite/src/node/server/environment.ts#L57-L145`](https://github.com/vitejs/vite/blob/e89f649086e1fe3b5a8fa73185bffafdae01ed41/packages/vite/src/node/server/environment.ts#L57-L145)。为了向后兼容，旧版 `server.moduleGraph` 与 `server.pluginContainer` 作为混合代理层保留 [`packages/vite/src/node/server/index.ts#L678-L692`](https://github.com/vitejs/vite/blob/e89f649086e1fe3b5a8fa73185bffafdae01ed41/packages/vite/src/node/server/index.ts#L678-L692)。
3. **开发态按需管线（Unbundled Dev & Bundled Dev）**：
   - 默认模式下，浏览器发起的 ESM 请求经由 Connect 中间件进入 `transformRequest`，通过 `pluginContainer.resolveId`、`load` 和 `transform` 按需即时转换，并借助 `_pendingRequests` 与失效时间戳解决并发竞态 [`packages/vite/src/node/server/transformRequest.ts#L77-L147`](https://github.com/vitejs/vite/blob/e89f649086e1fe3b5a8fa73185bffafdae01ed41/packages/vite/src/node/server/transformRequest.ts#L77-L147)。
   - 同时，源码中已内置实验性的 `BundledDev` 模式：当环境的 `options.isBundled` 为真，或在 `client` 环境开启 `experimental.bundledDev` 时，`DevEnvironment` 会禁用传统依赖预构建并启用 `BundledDev` [`packages/vite/src/node/server/environment.ts#L133-L139`](https://github.com/vitejs/vite/blob/e89f649086e1fe3b5a8fa73185bffafdae01ed41/packages/vite/src/node/server/environment.ts#L133-L139)。
4. **HMR 与跨端调用通道**：`NormalizedHotChannel` 不仅负责向客户端推送热更新载荷（`HotPayload`），还通过 `setInvokeHandler` 暴露了 `fetchModule`、`getBuiltins` 等 RPC 方法，使 SSR 或边缘运行时中的 `ModuleRunner` 能够通过统一通道向 Vite 主进程按需拉取并执行转换后的模块 [`packages/vite/src/node/server/environment.ts#L156-L182`](https://github.com/vitejs/vite/blob/e89f649086e1fe3b5a8fa73185bffafdae01ed41/packages/vite/src/node/server/environment.ts#L156-L182) [`packages/vite/src/node/server/hmr.ts#L122-L151`](https://github.com/vitejs/vite/blob/e89f649086e1fe3b5a8fa73185bffafdae01ed41/packages/vite/src/node/server/hmr.ts#L122-L151)。
5. **生产构建层（Rolldown 驱动）**：`build` 以兼容模式调用 `createBuilder` 只构建单个环境（多环境由 `builder.buildApp()` 编排），由 `resolveRolldownOptions` 将环境插件包装（`injectEnvironmentToHooks`）并映射为 `RolldownOptions`，开启 `experimental.viteMode: true` 与 Oxc 压缩等原生能力输出最终产物 [`packages/vite/src/node/build.ts#L575-L603`](https://github.com/vitejs/vite/blob/e89f649086e1fe3b5a8fa73185bffafdae01ed41/packages/vite/src/node/build.ts#L575-L603) [`packages/vite/src/node/build.ts#L655-L707`](https://github.com/vitejs/vite/blob/e89f649086e1fe3b5a8fa73185bffafdae01ed41/packages/vite/src/node/build.ts#L655-L707)。

```mermaid
flowchart TD
    CLI["CLI / JS API (cli.ts, index.ts)"] --> Dev["_createServer (server/index.ts)"]
    CLI --> Prod["createBuilder / build (build.ts)"]

    Dev --> HTTP["Connect 中间件与 HTTP/WS 服务"]
    Dev --> Watcher["Chokidar 文件监听"]
    Dev --> EnvMap["environments: Record#lt;string, DevEnvironment#gt;"]

    EnvMap --> Env["DevEnvironment (server/environment.ts)"]
    Env --> MG["EnvironmentModuleGraph"]
    Env --> PC["EnvironmentPluginContainer"]
    Env --> Hot["NormalizedHotChannel (hmr.ts)"]
    Env --> Trans["transformRequest (transformRequest.ts)"]

    HTTP --> Trans
    Hot -- "fetchModule RPC" --> Env
    Watcher -- "文件变更通知" --> Hot

    Prod --> RolldownCfg["resolveRolldownOptions (build.ts)"]
    RolldownCfg --> Rolldown["Rolldown 打包与 Oxc 压缩"]
```

## 3. 源码阅读路线

### Step 1：公共 API 与 CLI 入口

从 Node API 导出入口与 CLI 入口切入，了解 Vite 暴露的核心能力（`createServer`、`build`、`createBuilder`、`DevEnvironment`）以及 Rolldown 工具函数如何被直接集成进核心包。

**源码定位**：[`packages/vite/src/node/index.ts#L10-L40`](https://github.com/vitejs/vite/blob/e89f649086e1fe3b5a8fa73185bffafdae01ed41/packages/vite/src/node/index.ts#L10-L40)（`createServer`）；[`packages/vite/src/node/cli.ts#L40-L62`](https://github.com/vitejs/vite/blob/e89f649086e1fe3b5a8fa73185bffafdae01ed41/packages/vite/src/node/cli.ts#L40-L62)（`GlobalCLIOptions`）

### Step 2：开发服务器初始化流程

追踪 `createServer` 与 `_createServer` 的初始化流程：包括 `resolveConfig` 解析配置、初始化 `connect` 中间件栈、创建 HTTP/WebSocket 服务、启动 Chokidar 文件监听器，以及构造 `environments` 映射表与向后兼容代理。

**源码定位**：[`packages/vite/src/node/server/index.ts#L511-L550`](https://github.com/vitejs/vite/blob/e89f649086e1fe3b5a8fa73185bffafdae01ed41/packages/vite/src/node/server/index.ts#L511-L550)（`_createServer`）；[`packages/vite/src/node/server/index.ts#L578-L625`](https://github.com/vitejs/vite/blob/e89f649086e1fe3b5a8fa73185bffafdae01ed41/packages/vite/src/node/server/index.ts#L578-L625)（`createWebSocketServer`）

### Step 3：多环境抽象 DevEnvironment

精读 `DevEnvironment` 类的构造过程，理解每个环境如何独立维护 `EnvironmentModuleGraph`、`EnvironmentPluginContainer`、实验性 `BundledDev` 实例以及通过 `HotChannel` 注册 `fetchModule` 处理器。

**源码定位**：[`packages/vite/src/node/server/environment.ts#L57-L148`](https://github.com/vitejs/vite/blob/e89f649086e1fe3b5a8fa73185bffafdae01ed41/packages/vite/src/node/server/environment.ts#L57-L148)（`DevEnvironment`）；[`packages/vite/src/node/server/environment.ts#L156-L182`](https://github.com/vitejs/vite/blob/e89f649086e1fe3b5a8fa73185bffafdae01ed41/packages/vite/src/node/server/environment.ts#L156-L182)（`normalizeHotChannel`）

### Step 4：按需编译管线 transformRequest

深入 `transformRequest` 与 `doTransform`，掌握 Vite 开发态按需编译的核心管线：如何通过 `_pendingRequests` 复用并发请求、校验 `lastInvalidationTimestamp` 防止缓存脏写，以及查询 `moduleGraph` 缓存或触发 `loadAndTransform`。

**源码定位**：[`packages/vite/src/node/server/transformRequest.ts#L77-L147`](https://github.com/vitejs/vite/blob/e89f649086e1fe3b5a8fa73185bffafdae01ed41/packages/vite/src/node/server/transformRequest.ts#L77-L147)（`transformRequest`）；[`packages/vite/src/node/server/transformRequest.ts#L149-L200`](https://github.com/vitejs/vite/blob/e89f649086e1fe3b5a8fa73185bffafdae01ed41/packages/vite/src/node/server/transformRequest.ts#L149-L200)（`doTransform`）

### Step 5：HMR 热通道与更新边界协议

查看 `hmr.ts` 中对 `PropagationBoundary`、`HotUpdateOptions` 和 `HotChannel` 接口的定义，理解文件变更后如何沿模块依赖图向上传播直至找到热更新接收边界，并通过标准化热通道向客户端发送增量更新。

**源码定位**：[`packages/vite/src/node/server/hmr.ts#L107-L151`](https://github.com/vitejs/vite/blob/e89f649086e1fe3b5a8fa73185bffafdae01ed41/packages/vite/src/node/server/hmr.ts#L107-L151)（`HotChannel`）

### Step 6：生产构建与 Rolldown 配置映射

最后阅读生产构建入口 `build` 与 `resolveRolldownOptions`，了解 Vite 如何为每个环境注入插件上下文、配置 `viteMode: true` 与 Oxc 压缩策略，并交由 Rolldown 完成最终的静态资源打包。

**源码定位**：[`packages/vite/src/node/build.ts#L575-L603`](https://github.com/vitejs/vite/blob/e89f649086e1fe3b5a8fa73185bffafdae01ed41/packages/vite/src/node/build.ts#L575-L603)（`build`）；[`packages/vite/src/node/build.ts#L600-L707`](https://github.com/vitejs/vite/blob/e89f649086e1fe3b5a8fa73185bffafdae01ed41/packages/vite/src/node/build.ts#L600-L707)（`resolveRolldownOptions`）

## 4. 3 个值得借鉴的工程亮点

### 亮点 1：基于单调时间戳与 \_pendingRequests 的并发转换竞态控制

在并发请求和热更新交替发生时，同一个模块 URL 极易产生缓存竞态。`transformRequest` 在入口处记录单调递增时间戳 `monotonicDateNow()`，并将进行中的请求存入 `environment._pendingRequests`；当后续相同 URL 请求到达时，会比对 `pending.timestamp > module.lastInvalidationTimestamp`：若模块尚未失效则直接复用 `pending.request` 实现并发去重，若模块已在编译期间被失效，则调用 `pending.abort()` 清理旧状态并立即重新触发转换，从而以极小代价杜绝了“陈旧转换结果覆盖新状态”的隐蔽 Bug。

**源码定位**：[`packages/vite/src/node/server/transformRequest.ts#L77-L147`](https://github.com/vitejs/vite/blob/e89f649086e1fe3b5a8fa73185bffafdae01ed41/packages/vite/src/node/server/transformRequest.ts#L77-L147)（`transformRequest`）

### 亮点 2：基于 NormalizedHotChannel 的双向 RPC 模块拉取机制

Vite 没有为不同运行时（如 Node SSR、Edge Worker；浏览器端仍通过 HTTP 加载原生 ESM）编写两套独立的模块加载器，而是在 `DevEnvironment` 中将传输通道抽象为 `NormalizedHotChannel`，并通过 `setInvokeHandler` 注册 `fetchModule`、`getBuiltins` 等标准 RPC 方法。远端或同进程的 `ModuleRunner` 只需通过热通道发起调用即可按需获取转换后的代码与 SourceMap，使 HMR 推送与模块拉取共享同一套双向通信协议。

**源码定位**：[`packages/vite/src/node/server/environment.ts#L156-L182`](https://github.com/vitejs/vite/blob/e89f649086e1fe3b5a8fa73185bffafdae01ed41/packages/vite/src/node/server/environment.ts#L156-L182)（`setInvokeHandler`）

### 亮点 3：面向 Rolldown 与 Oxc 的零割裂插件桥接与渐进式原生化

Vite 8 在保留 Rollup 风格插件生态的同时完成了向 Rust 底层（Rolldown + Oxc）的平滑迁移。`resolveRolldownOptions` 通过 `injectEnvironmentToHooks` 为插件钩子注入环境上下文，并统一配置 `experimental.viteMode: true`、Oxc 压缩策略（如对 ES 库构建保留 `codegen: false` 以防破坏 Tree-shaking 注释）以及直接复用 Rolldown 的 AST 解析与压缩工具，实现了 JS 插件生态灵活性与 Rust 原生性能的平衡。

**源码定位**：[`packages/vite/src/node/build.ts#L600-L707`](https://github.com/vitejs/vite/blob/e89f649086e1fe3b5a8fa73185bffafdae01ed41/packages/vite/src/node/build.ts#L600-L707)（`resolveRolldownOptions`）

## 5. 选型边界与同类对比

在现代前端构建工具生态中，Vite（`vitejs/vite`）的核心选型边界在于**以通用插件接口统一“开发态原生 ESM 极速体验”与“生产态高性能打包”**。

| 维度 | Vite (`vitejs/vite`) | Webpack (`webpack/webpack`) | Rspack (`web-infra-dev/rspack`) | Parcel (`parcel-bundler/parcel`) | Rolldown (`rolldown/rolldown`) |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **核心定位** | 全栈/前端元工具链与多环境开发服务器 | 高度可定制的经典静态模块打包器 | Rust 实现的 Webpack 兼容型高性能打包器 | 零配置的全自动通用打包器 | Rust 实现的 Rollup 兼容型下一代打包器 |
| **开发态架构** | 原生 ESM 按需编译（可选实验性 `BundledDev`） | 全量/增量内存中 Bundle | Rust 全量/增量内存 Bundle | 本地缓存 + 增量 Bundle | 专注于底层打包与构建管线 |
| **生产态底层** | 深度集成 `rolldown/rolldown` 与 Oxc | JS 插件与 Tapable 管线 | Rust 原生打包核心 | Rust + JS 混合管线 | 自身即为 Rust 打包核心 |
| **多环境支持** | 内置 Environment API（`client` / `ssr` / 自定义） | 需通过多配置数组手动编排 | 兼容 Webpack 多配置模式 | 多 Target 自动推导 | 底层打包粒度，不直接管理 Dev 运行时 |

### 选型建议

- **与 `webpack/webpack`、`web-infra-dev/rspack` 对比**：如果项目存量重度依赖 Webpack Loader 生态且以超大型单页应用为主，`web-infra-dev/rspack` 提供了平滑的 Rust 加速迁移路径；而 Vite 凭借零打包冷启动、开箱即用的 HMR 协议以及围绕 Rollup/Rolldown 演进的简洁插件钩子，在新项目和元框架（Meta-framework）底座中更具优势。
- **与 `parcel-bundler/parcel` 对比**：Parcel 强调“零配置”和开箱即用的多格式入口自动推断；Vite 则在保持合理默认配置的同时，暴露了高度结构化的 `Environment` 与插件系统，更适合需要深度定制 SSR、边缘运行时和复杂构建管线的框架作者。
- **与 `rolldown/rolldown` 的关系**：`rolldown/rolldown` 是 Vite 8 的底层生产打包引擎与 AST/压缩基础设施（Vite 直接从 Rolldown 工具子模块导出 `parse`、`minify` 等 API [`packages/vite/src/node/index.ts#L10-L22`](https://github.com/vitejs/vite/blob/e89f649086e1fe3b5a8fa73185bffafdae01ed41/packages/vite/src/node/index.ts#L10-L22)）。纯库打包或无 Dev Server 诉求的底层构建场景可直接使用 Rolldown；需要开发服务器、HMR、HTML 处理与多环境编排时应选择 Vite。

## 6. 项目健康度

- **代码组织与模块化**：采用 `pnpm` Monorepo 管理，核心包 `packages/vite` 内部严格按 `node`（服务端与构建）、`client`（浏览器运行时）和 `module-runner`（通用模块执行器）划分边界，各模块职责清晰。
- **工程化与质量保障**：仓库配置了完整的分层测试体系，包括基于 Vitest 的单元测试（`test-unit`）以及覆盖 `serve`、`serve-bundled`、`build` 三种模式的多项目 E2E 测试（`test-e2e`）；代码规范与格式化已全面采用 Rust 工具链 `oxlint` 与 `oxfmt`，并配合 `simple-git-hooks` 与 `lint-staged` 在提交前强制校验。
- **架构演进与兼容性**：从源码中的 `warnFutureDeprecation` 标记与 `BundledDev` 实验特性可以看出，团队在推进 Environment API 与 Rolldown/Oxc 全面切换的过程中，对旧版 `server.moduleGraph`、`server.pluginContainer` 等 API 保持了温和的渐进式废弃策略，整体工程健康度极高。
