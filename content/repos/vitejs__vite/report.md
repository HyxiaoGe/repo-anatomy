# vitejs/vite 项目透视与源码解读

> 基于原生 ESM 按需编译开发服务器与 Rolldown 生产打包器的下一代前端构建工具。

- **主语言**：TypeScript
- **领域**：构建与包管理
- **适用场景**：最适合构建现代前端应用（Vue、React、Svelte 等）、全栈 SSR 框架以及需要极速冷启动与热更新体验的库开发场景。
- **源码阅读难度**：进阶
- **核心入口**：`packages/vite/src/node/index.ts`, `packages/vite/src/node/server/index.ts`, `packages/vite/src/node/build.ts`, `packages/vite/src/node/plugins/index.ts`, `packages/vite/src/node/optimizer/optimizer.ts`
- **同类竞品**：`webpack/webpack`, `parcel-bundler/parcel`, `rollup/rollup`
- **生成信息**：由 `google/gemini-4-hydrogen` 基于 commit `e89f649` 生成于 2026-12-19

## 1. 它是干嘛的与走红背景

在传统打包器时代，项目代码量越大，开发服务器启动时全量构建整个依赖图的耗时就越长，改一行代码往往需要等待数秒甚至数十秒才能看到反馈。Vite 解决的核心痛点正是**大型前端工程在开发阶段的冷启动缓慢与热更新卡顿**。

它的核心价值在于利用现代浏览器原生支持 ES 模块（ESM）的能力，将“全量打包”拆解为“源码按需单文件转译 + 第三方依赖预构建”。进入 Vite 8 后，项目进一步将底层的生产打包器与依赖预构建引擎统一为 Rust 编写的 **Rolldown**，并用 **Oxc** 承担高频的模块解析与 TS/JSX 转译，彻底打通了开发与生产环境的底层工具链。凭借极低的接入心智与兼容 Rollup 风格的插件生态，Vite 已成为当前主流前端框架与全栈元框架事实上的底层构建基座。

### 上手体感

使用官方脚手架交互式创建一个全新的 Vite 项目（需 Node\.js 20\.19\+ 或 22\.12\+）。

```bash
$ npm create vite@latest
```

*原样摘自：[`docs/guide/index.md#L51-L51`](https://github.com/vitejs/vite/blob/e89f649086e1fe3b5a8fa73185bffafdae01ed41/docs/guide/index.md#L51-L51)（`npm create vite@latest`）*

## 2. 核心工作原理

Vite 的核心设计哲学是**“开发态不打包，生产态统一打包”**：

```mermaid
flowchart LR
  Browser[浏览器发起模块请求] --> Server[开发服务器拦截请求]
  Server --> Cache{命中内存缓存或 304?}
  Cache -- 是 --> Return[直接返回缓存结果]
  Cache -- 否 --> Transform[插件管线按需转译 TS/JSX/CSS]
  Transform --> Rewrite[重写裸模块路径与注入 HMR]
  Rewrite --> Return
  Dep[第三方依赖 node_modules] --> PreBundle[后台预构建为单文件 ESM]
  PreBundle --> Rewrite
  Save[开发者保存文件] --> Watcher[文件监听触发 HMR]
  Watcher --> Boundary{沿依赖图找到更新边界?}
  Boundary -- 是 --> WS[WebSocket 推送局部模块更新]
  Boundary -- 否 --> Reload[降级触发浏览器整页刷新]
```

1. **开发态按需编译（Native ESM）**：浏览器直接请求源码入口。开发服务器拦截请求后，仅针对当前页面实际用到的模块执行插件链（如用 Oxc 将 TS/JSX 转译为标准 JS），默认不进行语法降级（假设现代浏览器），并把裸模块导入重写为可被浏览器识别的 URL。
2. **第三方依赖预构建**：对于成百上千个零散文件的 `node_modules` 依赖（如 Lodash 或 CommonJS 包），Vite 在后台使用 Rolldown 将其预构建为少数几个标准 ESM 单文件并缓存在磁盘中，避免浏览器并发请求风暴并解决 CJS/ESM 互操作问题。
3. **精准的热模块替换（HMR）**：文件保存时，服务端通过文件监听器精准定位受影响的环境与模块节点，沿反向依赖图向上查找声明了热更新接收边界的模块；若找到边界则通过 WebSocket 推送局部替换指令，否则（如修改 HTML 模板或处于循环导入环中）安全降级为整页刷新。
4. **生产态统一打包**：执行构建命令时，同一套插件管线与配置会被直接交给 Rolldown，进行 Tree-shaking、代码分割与资源压缩，输出高度优化的静态产物。注意在默认配置外，Vite 8 也提供了实验性的 `bundledDev` 模式用于探索开发态打包，该模式下文件监听与部分 HMR 钩子行为会有所不同。

## 3. 真本事与适用边界

### 真本事

- 开发态按需转换配合 ETag 304 短路与并发请求去重，只编译当前访问到的模块，并能在模块中途失效时自动丢弃陈旧的进行中请求，兼具启动速度与并发安全性。
  *源码依据：[`packages/vite/src/node/server/transformRequest.ts#L105-L147`](https://github.com/vitejs/vite/blob/e89f649086e1fe3b5a8fa73185bffafdae01ed41/packages/vite/src/node/server/transformRequest.ts#L105-L147)（`transformRequest`）；[`packages/vite/src/node/server/middlewares/transform.ts#L94-L128`](https://github.com/vitejs/vite/blob/e89f649086e1fe3b5a8fa73185bffafdae01ed41/packages/vite/src/node/server/middlewares/transform.ts#L94-L128)（`cachedTransformMiddleware`） · → 源码 Step 2 · → 亮点 1*
- Vite 8 将核心转译与打包引擎全面切换至 Rust 原生的 Rolldown 与 Oxc，且同一套内置插件管线同时服务于开发与生产环境（在打包环境还可自动切换为原生 alias 插件），大幅缩小了开发与生产的行为差异。
  *源码依据：[`packages/vite/src/node/plugins/index.ts#L45-L158`](https://github.com/vitejs/vite/blob/e89f649086e1fe3b5a8fa73185bffafdae01ed41/packages/vite/src/node/plugins/index.ts#L45-L158)（`resolvePlugins`）；[`packages/vite/src/node/plugins/oxc.ts#L120-L150`](https://github.com/vitejs/vite/blob/e89f649086e1fe3b5a8fa73185bffafdae01ed41/packages/vite/src/node/plugins/oxc.ts#L120-L150)（`transformWithOxc`）；[`packages/vite/src/node/build.ts#L844-L954`](https://github.com/vitejs/vite/blob/e89f649086e1fe3b5a8fa73185bffafdae01ed41/packages/vite/src/node/build.ts#L844-L954)（`buildEnvironment`） · → 源码 Step 3*
- 依赖预构建通过“后台扫描 \+ 首屏静态导入爬取结束协调”的机制，在提前合并第三方依赖减少 HTTP 请求的同时，尽量避免因动态\/遗漏依赖导致的浏览器连续全页刷新。
  *源码依据：[`packages/vite/src/node/optimizer/optimizer.ts#L166-L295`](https://github.com/vitejs/vite/blob/e89f649086e1fe3b5a8fa73185bffafdae01ed41/packages/vite/src/node/optimizer/optimizer.ts#L166-L295)（`init`）；[`packages/vite/src/node/optimizer/optimizer.ts#L643-L710`](https://github.com/vitejs/vite/blob/e89f649086e1fe3b5a8fa73185bffafdae01ed41/packages/vite/src/node/optimizer/optimizer.ts#L643-L710)（`onCrawlEnd`） · → 源码 Step 4 · → 亮点 2*
- 原生内置 Environment API 抽象，允许在同一个开发服务器实例中为客户端、SSR 或自定义运行时维护隔离的模块图、插件过滤与配置继承。
  *源码依据：[`packages/vite/src/node/baseEnvironment.ts#L13-L61`](https://github.com/vitejs/vite/blob/e89f649086e1fe3b5a8fa73185bffafdae01ed41/packages/vite/src/node/baseEnvironment.ts#L13-L61)（`PartialEnvironment`） · → 亮点 3*

### 局限与不适用边界

- 开发态默认假设运行在现代浏览器上，转译目标设为 `esnext` 而不做语法降级；生产构建默认目标也设为 Baseline 广泛可用版本（约 2023 年中期的浏览器），如需兼容老旧浏览器必须显式配置或引入 `@vitejs/plugin-legacy`。
  *文档依据：[`docs/guide/index.md#L25-L27`](https://github.com/vitejs/vite/blob/e89f649086e1fe3b5a8fa73185bffafdae01ed41/docs/guide/index.md#L25-L27)（`esnext`）*
- 热更新并非万能：当被修改的模块位于循环依赖环中导致无法恢复执行顺序、向上传播找不到 HMR 边界，或修改了非 JS 导入的 `.html` 模板文件时，Vite 会主动降级为整页刷新。
  *源码依据：[`packages/vite/src/node/server/hmr.ts#L908-L974`](https://github.com/vitejs/vite/blob/e89f649086e1fe3b5a8fa73185bffafdae01ed41/packages/vite/src/node/server/hmr.ts#L908-L974)（`isNodeWithinCircularImports`）；[`packages/vite/src/node/server/hmr.ts#L684-L777`](https://github.com/vitejs/vite/blob/e89f649086e1fe3b5a8fa73185bffafdae01ed41/packages/vite/src/node/server/hmr.ts#L684-L777)（`updateModules`）*
- 实验性的 `experimental.bundledDev`（开发态打包）模式目前仍处于演进中，开启后默认文件监听根路径与常规 `hotUpdate` \/ `handleHotUpdate` 热更新钩子均尚未完整接入。
  *源码依据：[`packages/vite/src/node/server/index.ts#L598-L605`](https://github.com/vitejs/vite/blob/e89f649086e1fe3b5a8fa73185bffafdae01ed41/packages/vite/src/node/server/index.ts#L598-L605)（`bundledDev`）；[`packages/vite/src/node/server/hmr.ts#L467-L470`](https://github.com/vitejs/vite/blob/e89f649086e1fe3b5a8fa73185bffafdae01ed41/packages/vite/src/node/server/hmr.ts#L467-L470)（`bundledDev`）*
- 由于开发态依赖浏览器原生 ESM 按需加载，当大型项目包含数千个未合并的细碎源码模块且首屏瀑布流依赖极深时，首次冷加载仍可能受到浏览器 HTTP 并发请求数限制的影响。
  *依据：经验判断*

## 4. 同类项目怎么选

在现代前端构建生态中，选型的核心权衡在于**“开发态是否使用原生 ESM 按需编译”**与**“底层转译/打包引擎的原生化程度”**。

| 维度 | Vite (`vitejs/vite` v8) | `webpack/webpack` | `parcel-bundler/parcel` | `rollup/rollup` |
| :--- | :--- | :--- | :--- | :--- |
| **核心定位** | 全栈前端构建工具与开发服务器 | 高度可配置的传统全量打包器 | 零配置全功能应用打包器 | 专注于库与 ESM 输出的打包器 |
| **开发态模型** | 原生 ESM 按需编译（可选实验性 `bundledDev`） | 全量/增量内存打包（Bundle-based） | 内存打包与多核编译缓存 | 仅打包，需配合外部开发服务器 |
| **底层引擎** | Rolldown（Rust）+ Oxc | JS 生态（Babel/Terser 等可插拔） | Rust（SWC）+ JS 混合管线 | 纯 JS 引擎（插件接口兼容 Vite） |
| **扩展生态** | 兼容 Rollup/Rolldown 插件，生态最活跃 | 庞大的 Loader 与 Plugin 生态 | 内置开箱即用，自定义插件相对小众 | 丰富的 Rollup 插件生态 |

### 选型建议
- **现代 Web 应用与全栈框架（React / Vue / Svelte 等）**：首选 **Vite**。它在保持 Rollup 风格简洁插件 API 的同时，通过 Rolldown 与 Oxc 消除了以往“开发环境用 esbuild、生产环境用 Rollup”的双引擎行为差异，冷启动与热更新体验均衡。
- **重度依赖存量 Webpack 插件或复杂 Module Federation 的大型老项目**：继续使用 **`webpack/webpack`** 或评估现代兼容替代品（如 Rspack），迁移成本远低于重写整套构建逻辑。
- **追求极致零配置、不想维护任何配置文件的小型应用**：**`parcel-bundler/parcel`** 依然是省心选择。
- **纯前端工具库或 Node.js 包打包**：若不需要开发服务器、HMR 与 HTML 处理，直接使用 **`rollup/rollup`**（或直接使用 Rolldown）更加轻量纯粹。

## 5. 项目健康度

从仓库结构与工程配置来看，`vitejs/vite` 处于极高的工程成熟度：
- **多层级测试覆盖**：`package.json` 配置了基于 Vitest 的单元测试（`test-unit`）以及基于 Playwright Chromium 的端到端测试矩阵（涵盖 `serve`、`serve-bundled` 与 `build` 三种模式），此外还包含类型定义测试（`__tests_dts__`）与文档构建校验（`test-docs`）。
- **工具链与代码规范**：全面采用 `oxlint` 进行静态检查、`oxfmt` 进行格式化，并通过 `simple-git-hooks` 与 `lint-staged` 在提交前强制校验；CI 工作流包含生态联动测试（`ecosystem-ci-trigger.yml`）与安全扫描（`semgrep.yml`、`zizmor.yml`）。
- **版本与引擎演进**：当前为 v8.4.4 主版本周期，核心依赖已收敛至 `rolldown`（~1.5.1）、`lightningcss` 与 `postcss`，并明确声明要求 Node.js `^20.19.0 || >=22.12.0`。

---

> **以下为源码深度解读部分**：基于本次实际精读 **11 个仓库文件（共 2413 行内容）** 生成，所有源码定位均锁定于 commit `e89f649`。

## 6. 源码级架构与模块映射

Vite 8 在架构上采用“多环境抽象 + 通用插件管线 + 双引擎执行”的设计：开发态以 `connect` 中间件管线与原生 ESM 按需编译为核心，生产态以 Rolldown 为统一打包器，并通过 Oxc 完成高频的模块解析与语法转译。

### 核心目录与职责映射
- **配置与环境抽象**：`packages/vite/src/node/baseEnvironment.ts` 定义了 `PartialEnvironment` 与 `BaseEnvironment`（[`packages/vite/src/node/baseEnvironment.ts#L13-L122`](https://github.com/vitejs/vite/blob/e89f649086e1fe3b5a8fa73185bffafdae01ed41/packages/vite/src/node/baseEnvironment.ts#L13-L122)），通过 `Proxy` 实现环境专属配置（如 `client`、`ssr` 或自定义运行时）向顶层配置的按需回退，使同一套插件钩子能在不同消费端独立维护模块图。
- **开发服务器与中间件管线**：`packages/vite/src/node/server/index.ts` 中的 `_createServer` 负责装配 `connect` 中间件栈、WebSocket 服务、Chokidar 文件监听器与各环境实例（[`packages/vite/src/node/server/index.ts#L517-L625`](https://github.com/vitejs/vite/blob/e89f649086e1fe3b5a8fa73185bffafdae01ed41/packages/vite/src/node/server/index.ts#L517-L625)）。默认模式下，请求依次经过代理、基础路径、`/public` 静态资源、`transformMiddleware`、原始文件系统服务与 HTML 回退中间件（[`packages/vite/src/node/server/index.ts#L1135-L1208`](https://github.com/vitejs/vite/blob/e89f649086e1fe3b5a8fa73185bffafdae01ed41/packages/vite/src/node/server/index.ts#L1135-L1208)）。
- **按需转换与缓存**：`packages/vite/src/node/server/middlewares/transform.ts` 负责拦截模块请求并配合 `cachedTransformMiddleware` 处理 ETag 304 协商缓存（[`packages/vite/src/node/server/middlewares/transform.ts#L94-L148`](https://github.com/vitejs/vite/blob/e89f649086e1fe3b5a8fa73185bffafdae01ed41/packages/vite/src/node/server/middlewares/transform.ts#L94-L148)）；实际编译调度由 `packages/vite/src/node/server/transformRequest.ts` 的 `transformRequest` 与 `doTransform` 完成（[`packages/vite/src/node/server/transformRequest.ts#L77-L206`](https://github.com/vitejs/vite/blob/e89f649086e1fe3b5a8fa73185bffafdae01ed41/packages/vite/src/node/server/transformRequest.ts#L77-L206)）。
- **热更新（HMR）引擎**：`packages/vite/src/node/server/hmr.ts` 实现了文件变更响应（`handleHMRUpdate`）、沿 `importers` 反向传播边界（`updateModules`）以及循环依赖安全检测（`isNodeWithinCircularImports`）（[`packages/vite/src/node/server/hmr.ts#L411-L451`](https://github.com/vitejs/vite/blob/e89f649086e1fe3b5a8fa73185bffafdae01ed41/packages/vite/src/node/server/hmr.ts#L411-L451)，[`packages/vite/src/node/server/hmr.ts#L684-L777`](https://github.com/vitejs/vite/blob/e89f649086e1fe3b5a8fa73185bffafdae01ed41/packages/vite/src/node/server/hmr.ts#L684-L777)）。
- **依赖预构建（Optimizer）**：`packages/vite/src/node/optimizer/optimizer.ts` 管理第三方依赖的缓存校验、后台扫描与基于 Rolldown 的预构建调度，并在静态导入爬取期协调新发现依赖的重跑（[`packages/vite/src/node/optimizer/optimizer.ts#L166-L295`](https://github.com/vitejs/vite/blob/e89f649086e1fe3b5a8fa73185bffafdae01ed41/packages/vite/src/node/optimizer/optimizer.ts#L166-L295)，[`packages/vite/src/node/optimizer/optimizer.ts#L643-L710`](https://github.com/vitejs/vite/blob/e89f649086e1fe3b5a8fa73185bffafdae01ed41/packages/vite/src/node/optimizer/optimizer.ts#L643-L710)）。
- **通用插件管线与原生加速**：`packages/vite/src/node/plugins/index.ts` 的 `resolvePlugins` 按 `pre`、`normal`、`post` 顺序编排内置插件（[`packages/vite/src/node/plugins/index.ts#L45-L158`](https://github.com/vitejs/vite/blob/e89f649086e1fe3b5a8fa73185bffafdae01ed41/packages/vite/src/node/plugins/index.ts#L45-L158)），其中 `packages/vite/src/node/plugins/oxc.ts` 调用 `rolldown/utils` 与 `rolldown/experimental` 完成 TS/JSX 转译（[`packages/vite/src/node/plugins/oxc.ts#L1-L150`](https://github.com/vitejs/vite/blob/e89f649086e1fe3b5a8fa73185bffafdae01ed41/packages/vite/src/node/plugins/oxc.ts#L1-L150)）。
- **生产构建**：`packages/vite/src/node/build.ts` 将环境配置映射为 `RolldownOptions` 并驱动 `rolldown` 输出静态资源或启动 watch 模式（[`packages/vite/src/node/build.ts#L575-L707`](https://github.com/vitejs/vite/blob/e89f649086e1fe3b5a8fa73185bffafdae01ed41/packages/vite/src/node/build.ts#L575-L707)，[`packages/vite/src/node/build.ts#L844-L954`](https://github.com/vitejs/vite/blob/e89f649086e1fe3b5a8fa73185bffafdae01ed41/packages/vite/src/node/build.ts#L844-L954)）。

```mermaid
flowchart LR
  Config[配置与 Environment 抽象] --> Plugins[resolvePlugins 通用插件管线]
  Plugins --> DevServer[开发服务器 _createServer]
  Plugins --> Build[生产构建 buildEnvironment]
  DevServer --> Transform[transformRequest 按需编译]
  DevServer --> Optimizer[DepsOptimizer 预构建]
  DevServer --> HMR[hmr.ts 边界传播]
  Transform --> Oxc[oxcPlugin / oxcResolvePlugin]
  Optimizer --> Rolldown[Rolldown 引擎]
  Build --> Rolldown
```

## 7. 源码阅读路线

### Step 1：开发服务器初始化与中间件管线装配

从 `_createServer` 切入，观察开发服务器如何初始化 `connect` 中间件容器、WebSocket 服务、Chokidar 文件监听器以及默认挂载的中间件链条（从代理、`/public` 静态文件到 `transformMiddleware` 与 `indexHtmlMiddleware`）。

**源码定位**：[`packages/vite/src/node/server/index.ts#L517-L615`](https://github.com/vitejs/vite/blob/e89f649086e1fe3b5a8fa73185bffafdae01ed41/packages/vite/src/node/server/index.ts#L517-L615)（`_createServer`）；[`packages/vite/src/node/server/index.ts#L1135-L1208`](https://github.com/vitejs/vite/blob/e89f649086e1fe3b5a8fa73185bffafdae01ed41/packages/vite/src/node/server/index.ts#L1135-L1208)（`transformMiddleware`）

### Step 2：按需请求拦截、缓存协商与转换调度

跟踪浏览器请求如何先经过 `cachedTransformMiddleware` 进行 ETag 304 短路，再进入 `transformRequest` 与 `doTransform` 执行模块解析、内存缓存命中检查、并发请求合并以及插件链加载转译。

**源码定位**：[`packages/vite/src/node/server/middlewares/transform.ts#L94-L128`](https://github.com/vitejs/vite/blob/e89f649086e1fe3b5a8fa73185bffafdae01ed41/packages/vite/src/node/server/middlewares/transform.ts#L94-L128)（`cachedTransformMiddleware`）；[`packages/vite/src/node/server/transformRequest.ts#L77-L206`](https://github.com/vitejs/vite/blob/e89f649086e1fe3b5a8fa73185bffafdae01ed41/packages/vite/src/node/server/transformRequest.ts#L77-L206)（`transformRequest`）

### Step 3：通用插件管线与 Oxc 原生转译集成

查看 `resolvePlugins` 如何按阶段编排内置插件（包括在打包环境自动切换为 `nativeAliasPlugin`），并深入 `oxc.ts` 了解 Vite 8 如何通过 `transformWithOxc` 完成 TS/JSX 转译与 sourcemap 拼接。

**源码定位**：[`packages/vite/src/node/plugins/index.ts#L45-L158`](https://github.com/vitejs/vite/blob/e89f649086e1fe3b5a8fa73185bffafdae01ed41/packages/vite/src/node/plugins/index.ts#L45-L158)（`resolvePlugins`）；[`packages/vite/src/node/plugins/oxc.ts#L120-L150`](https://github.com/vitejs/vite/blob/e89f649086e1fe3b5a8fa73185bffafdae01ed41/packages/vite/src/node/plugins/oxc.ts#L120-L150)（`transformWithOxc`）

### Step 4：第三方依赖扫描与 Rolldown 预构建机制

阅读 `optimizer.ts` 中的 `init` 与 `registerMissingImport`，理解 Vite 如何加载磁盘缓存元数据、在后台扫描并调用 Rolldown 预构建第三方依赖，以及如何在运行时动态接管新发现的缺失依赖。

**源码定位**：[`packages/vite/src/node/optimizer/optimizer.ts#L166-L295`](https://github.com/vitejs/vite/blob/e89f649086e1fe3b5a8fa73185bffafdae01ed41/packages/vite/src/node/optimizer/optimizer.ts#L166-L295)（`init`）；[`packages/vite/src/node/optimizer/optimizer.ts#L561-L622`](https://github.com/vitejs/vite/blob/e89f649086e1fe3b5a8fa73185bffafdae01ed41/packages/vite/src/node/optimizer/optimizer.ts#L561-L622)（`registerMissingImport`）

### Step 5：热模块替换（HMR）的边界传播与降级策略

沿着 `handleHMRUpdate` -> `updateModules` 梳理文件变更后的处理路径：配置文件变更自动重启，普通模块沿 `importers` 向上传播查找接受边界，并在遇到死胡同或循环导入环时安全回退到 `full-reload`。

**源码定位**：[`packages/vite/src/node/server/hmr.ts#L411-L451`](https://github.com/vitejs/vite/blob/e89f649086e1fe3b5a8fa73185bffafdae01ed41/packages/vite/src/node/server/hmr.ts#L411-L451)（`handleHMRUpdate`）；[`packages/vite/src/node/server/hmr.ts#L684-L777`](https://github.com/vitejs/vite/blob/e89f649086e1fe3b5a8fa73185bffafdae01ed41/packages/vite/src/node/server/hmr.ts#L684-L777)（`updateModules`）；[`packages/vite/src/node/server/hmr.ts#L908-L974`](https://github.com/vitejs/vite/blob/e89f649086e1fe3b5a8fa73185bffafdae01ed41/packages/vite/src/node/server/hmr.ts#L908-L974)（`isNodeWithinCircularImports`）

### Step 6：生产构建与 Rolldown 配置映射

最后查看 `build.ts` 中的 `resolveRolldownOptions` 与 `buildEnvironment`，了解多环境配置如何被映射为 `RolldownOptions`，并支持单次构建输出与 `options.watch` 持续监听模式。

**源码定位**：[`packages/vite/src/node/build.ts#L575-L707`](https://github.com/vitejs/vite/blob/e89f649086e1fe3b5a8fa73185bffafdae01ed41/packages/vite/src/node/build.ts#L575-L707)（`build`）；[`packages/vite/src/node/build.ts#L844-L954`](https://github.com/vitejs/vite/blob/e89f649086e1fe3b5a8fa73185bffafdae01ed41/packages/vite/src/node/build.ts#L844-L954)（`buildEnvironment`）

## 8. 3 个值得借鉴的工程亮点

### 亮点 1：并发请求去重与基于时间戳的防竞态失效机制

在开发态高并发请求同一模块（或浏览器快速刷新）时，`transformRequest` 通过 `environment._pendingRequests` 对相同 URL 进行请求合并（in-flight deduplication），避免重复执行插件链。更关键的是它引入了单调递增时间戳比对：当请求 B 抵达时若发现已有进行中的请求 A，会检查 `pending.timestamp > module.lastInvalidationTimestamp`；若模块在 A 处理中途已被 HMR 失效，则直接调用 `pending.abort()` 丢弃过期缓存并重新触发编译，彻底杜绝并发竞态导致的陈旧代码返回。

**源码定位**：[`packages/vite/src/node/server/transformRequest.ts#L105-L147`](https://github.com/vitejs/vite/blob/e89f649086e1fe3b5a8fa73185bffafdae01ed41/packages/vite/src/node/server/transformRequest.ts#L105-L147)（`transformRequest`）

### 亮点 2：扫描\-爬取双阶段协调的预构建调度策略

依赖预构建并非简单地“扫描完再阻塞启动”。`init` 在后台异步启动源码依赖扫描与 Rolldown 预构建的同时，通过 `environment.waitForRequestsIdle().then(onCrawlEnd)` 监听首屏真实静态导入的爬取结束。在默认 `holdUntilCrawlEnd` 策略下，预构建结果会暂缓提交至浏览器，直到 `onCrawlEnd` 对比“扫描器发现的依赖”与“真实请求爬取到的依赖”；若发现遗漏或 CJS 互操作不匹配，立即取消旧任务并合并重跑，从而把原本可能发生的多次浏览器全页刷新收敛为一次无感等待。

**源码定位**：[`packages/vite/src/node/optimizer/optimizer.ts#L166-L295`](https://github.com/vitejs/vite/blob/e89f649086e1fe3b5a8fa73185bffafdae01ed41/packages/vite/src/node/optimizer/optimizer.ts#L166-L295)（`init`）；[`packages/vite/src/node/optimizer/optimizer.ts#L643-L710`](https://github.com/vitejs/vite/blob/e89f649086e1fe3b5a8fa73185bffafdae01ed41/packages/vite/src/node/optimizer/optimizer.ts#L643-L710)（`onCrawlEnd`）

### 亮点 3：基于 Proxy 的多环境配置继承与零 AST 轻量级 HMR 词法扫描

为支持多端（Client、SSR、Worker 等）并行开发，`PartialEnvironment` 利用 JS `Proxy` 将环境级配置与顶层全局配置透明融合，使插件无需感知多套配置合并逻辑即可读取隔离的 `logger` 与 `moduleGraph`。而在 HMR 边界分析环节，`lexAcceptedHmrDeps` 针对 `import.meta.hot.accept(...)` 仅允许字符串字面量或字面量数组的语言约束，手写了一个极简有限状态机进行词法扫描，避免为了提取热更新边界而对整个源文件调用重量级的 AST 解析器（如 `@babel/parser`）。

**源码定位**：[`packages/vite/src/node/baseEnvironment.ts#L13-L61`](https://github.com/vitejs/vite/blob/e89f649086e1fe3b5a8fa73185bffafdae01ed41/packages/vite/src/node/baseEnvironment.ts#L13-L61)（`PartialEnvironment`）；[`packages/vite/src/node/server/hmr.ts#L1010-L1014`](https://github.com/vitejs/vite/blob/e89f649086e1fe3b5a8fa73185bffafdae01ed41/packages/vite/src/node/server/hmr.ts#L1010-L1014)（`lexAcceptedHmrDeps`）
