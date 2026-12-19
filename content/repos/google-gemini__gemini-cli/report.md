# google-gemini/gemini-cli 项目透视与源码解读

> Google 官方开源的终端 AI 编程智能体（现主要面向企业级 Gemini Code Assist 工作流），内置流式 ReAct 推理循环、AST 级策略引擎、派生总线隔离与沙箱化工具调度。

- **主语言**：TypeScript
- **领域**：大模型应用与 Agent / 命令行与终端
- **适用场景**：拥有 Gemini Code Assist Standard\/Enterprise 许可的 Google Cloud 企业开发团队，以及希望研读大型 TypeScript 终端 Agent 工程架构的开发者。
- **源码阅读难度**：深入
- **核心入口**：`packages/cli/src/gemini.tsx`, `packages/core/src/core/client.ts`, `packages/core/src/core/turn.ts`, `packages/core/src/scheduler/scheduler.ts`, `packages/core/src/policy/policy-engine.ts`
- **同类竞品**：`anthropics/claude-code`, `openai/codex`, `sst/opencode`, `google-gemini/gemini-api-cli`
- **生成信息**：由 `google/gemini-4-hydrogen` 基于 commit `84cf74b` 生成于 2026-12-19

## 1. 它是干嘛的与走红背景

Gemini CLI（`gemini`）是 Google 开源的终端 AI 编程智能体，解决开发者在命令行中直接让大模型理解大型代码库、执行文件编辑、运行 Shell 命令以及连接外部 MCP 服务与 IDE 上下文的痛点。

与早期面向所有个人开发者的定位不同，项目文档明确指出：自 2026 年 6 月 18 日起，个人免费版与 Google AI Pro/Ultra 订阅已迁移至 Antigravity CLI，Gemini CLI 现主要维护用于 Google Cloud 上的 **Gemini Code Assist Standard / Enterprise** 与 **Code Assist for GitHub** 企业级工作流（同时兼容历史付费 API 与 Vertex 密钥）。凭借超过 11 万 GitHub Stars 与 1.5 万 Forks 的社区体量（来自 GitHub 元数据），它也是目前工业界架构最完备的开源 TypeScript 终端 Agent 参考实现之一。

### 上手体感

无需全局安装，通过 npx 即可直接启动 Gemini CLI 终端交互界面（需具备企业 Code Assist 许可或受支持的付费 API\/Vertex 密钥）。

```bash
# Using npx (no installation required)
npx @google/gemini-cli
```

*原样摘自：[`README.md#L41-L42`](https://github.com/google-gemini/gemini-cli/blob/84cf74b131c2fce9c57d6f7aa7fff2602149b146/README.md#L41-L42)（`npx @google/gemini-cli`）*

## 2. 核心工作原理

```mermaid
flowchart TD
  U[用户输入指令或管道输入] --> Boot[入口启动与配置/信任加载]
  Boot -->|未在沙箱中且已配置沙箱| Sandbox[重拉起沙箱子进程]
  Boot -->|主进程就绪| Mode{运行模式路由}
  Mode -->|交互模式| TUI[终端界面接收输入]
  Mode -->|非交互/ACP| Headless[无头或协议流处理]
  TUI --> Loop[核心推理轮次]
  Headless --> Loop
  Loop -->|触发阈值时| Compress[历史折叠与上下文压缩]
  Loop --> Model[模型路由与流式生成]
  Model -->|纯文本回复| CheckNext{是否需要自动续聊}
  Model -->|请求调用工具| Sched[工具调度器接管]
  Sched --> Policy{策略引擎与用户确认}
  Policy -->|拒绝或取消| Loop
  Policy -->|放行| Exec[执行本地工具/MCP/子智能体]
  Exec -->|回传结果| Loop
  CheckNext -->|模型未完成且未跳过检查| Loop
  CheckNext -->|完成| Done[输出最终结果]
```

1. **按需沙箱重拉起与多模式接入**：CLI 启动后先加载配置、文件夹信任状态与认证信息；仅当外部未处于沙箱且用户配置了沙箱环境时，才在宿主机完成认证和信任检查后重拉起沙箱子进程，随后按参数分发至交互式终端 UI、非交互批处理或 ACP 协议服务。
2. **上下文预算保护与模型路由**：每轮推理前，系统会按配置选择上下文管理器或旧版历史压缩服务（达到字节或 Token 阈值时自动折叠早期工具输出或生成摘要），并结合可用性策略将请求路由至当前可用模型；若开启 IDE 模式且当前无待处理的工具调用，还会增量注入编辑器打开文件与光标上下文。
3. **流式事件驱动与工具并发调度**：模型流式输出被实时解析为思考过程、正文文本与工具调用请求；工具调度器先经策略引擎与确认总线校验（需要时暂停等待用户确认），随后将连续的可并行工具批量并发执行，并把结果写回对话历史驱动下一轮推理。
4. **死循环兜底与自动续聊**：内置死循环检测器持续监控重复工具调用或异常输出；若模型在无工具调用的情况下结束当前轮次，且未触发配额错误或跳过检查开关，系统会通过轻量检查判定是否应由模型继续输出，避免长任务中途意外截断。

## 3. 真本事与适用边界

### 真本事

- 具备工业级 Shell AST 安全审计能力：策略引擎不仅匹配工具名，还会解析 Shell 语法树并递归剥离 `bash -c` 等嵌套包装器，检测到重定向或命令替换时自动将放行规则降级为需用户确认。
  *源码依据：[`packages/core/src/policy/policy-engine.ts#L562-L636`](https://github.com/google-gemini/gemini-cli/blob/84cf74b131c2fce9c57d6f7aa7fff2602149b146/packages/core/src/policy/policy-engine.ts#L562-L636)（`shouldDowngradeForRedirection`）；[`packages/core/src/policy/policy-engine.ts#L705-L757`](https://github.com/google-gemini/gemini-cli/blob/84cf74b131c2fce9c57d6f7aa7fff2602149b146/packages/core/src/policy/policy-engine.ts#L705-L757)（`stripShellWrapper`） · → 亮点 2*
- 子智能体权限隔离严密：本地子智能体通过不可信的派生消息总线接入主循环，发布请求时会自动剥离伪造的强制放行标志与服务元数据，并强制锁定子智能体作用域。
  *源码依据：[`packages/core/src/confirmation-bus/message-bus.ts#L57-L98`](https://github.com/google-gemini/gemini-cli/blob/84cf74b131c2fce9c57d6f7aa7fff2602149b146/packages/core/src/confirmation-bus/message-bus.ts#L57-L98)（`derive(subagentName: string): MessageBus`）；[`packages/core/src/confirmation-bus/message-bus.ts#L111-L132`](https://github.com/google-gemini/gemini-cli/blob/84cf74b131c2fce9c57d6f7aa7fff2602149b146/packages/core/src/confirmation-bus/message-bus.ts#L111-L132)（`TOOL_CONFIRMATION_REQUEST`）；[`packages/core/src/agents/local-executor.ts#L191-L205`](https://github.com/google-gemini/gemini-cli/blob/84cf74b131c2fce9c57d6f7aa7fff2602149b146/packages/core/src/agents/local-executor.ts#L191-L205)（`subagentMessageBus`） · → 亮点 1*
- 分层上下文与内存治理成熟：支持按字节阈值自动折叠早期工具输出、为近期轮次与文件检索类工具保留高保真原文，并在 Token 预算吃紧时触发摘要压缩与溢出保护。
  *源码依据：[`packages/core/src/core/client.ts#L775-L802`](https://github.com/google-gemini/gemini-cli/blob/84cf74b131c2fce9c57d6f7aa7fff2602149b146/packages/core/src/core/client.ts#L775-L802)（`ContextWindowWillOverflow`）；[`packages/core/src/context/chatCompressionService.ts#L45-L67`](https://github.com/google-gemini/gemini-cli/blob/84cf74b131c2fce9c57d6f7aa7fff2602149b146/packages/core/src/context/chatCompressionService.ts#L45-L67)（`RETRIEVAL_TOOL_NAMES_EXEMPT_FROM_COLLAPSE`）；[`packages/core/src/context/chatCompressionService.ts#L178-L214`](https://github.com/google-gemini/gemini-cli/blob/84cf74b131c2fce9c57d6f7aa7fff2602149b146/packages/core/src/context/chatCompressionService.ts#L178-L214)（`collapseOlderFunctionResponses`） · → 亮点 3*
- 工具调度兼顾并发效率与状态秩序：调度器支持将连续的可并行工具调用合并为并发批次执行，同时在批处理前优先排序主题更新工具并并发完成策略与确认校验。
  *源码依据：[`packages/core/src/scheduler/scheduler.ts#L371-L421`](https://github.com/google-gemini/gemini-cli/blob/84cf74b131c2fce9c57d6f7aa7fff2602149b146/packages/core/src/scheduler/scheduler.ts#L371-L421)（`_startBatch`）；[`packages/core/src/scheduler/scheduler.ts#L545-L592`](https://github.com/google-gemini/gemini-cli/blob/84cf74b131c2fce9c57d6f7aa7fff2602149b146/packages/core/src/scheduler/scheduler.ts#L545-L592)（`isParallelizable`） · → 源码 Step 4*

### 局限与不适用边界

- 据项目 README 明确声明，自 2026 年 6 月 18 日起个人免费版与 Google AI Pro\/Ultra 订阅已迁移至 Antigravity CLI，本项目现主要面向 Google Cloud 企业级 Code Assist 工作流，且未针对 Gemini 4\+ 系列模型优化，不适用于模型基准评测。
  *文档依据：[`README.md#L10-L25`](https://github.com/google-gemini/gemini-cli/blob/84cf74b131c2fce9c57d6f7aa7fff2602149b146/README.md#L10-L25)（`Enterprise Code Assist only`）*
- 策略引擎在 Shell 包装器嵌套超过 5 层或语法解析失败时采取保守降级策略（非交互模式或受限规则下直接拒绝，交互模式下强制退回用户确认），复杂动态拼接的 Shell 命令在自动化无头流水线中可能频繁被拦截。
  *源码依据：[`packages/core/src/policy/policy-engine.ts#L551-L594`](https://github.com/google-gemini/gemini-cli/blob/84cf74b131c2fce9c57d6f7aa7fff2602149b146/packages/core/src/policy/policy-engine.ts#L551-L594)（`MAX_POLICY_WRAPPER_DEPTH`）*
- 尽管存在历史折叠与压缩机制，但当单次请求与工具返回累计估算 Token 仍超出模型剩余窗口时，推理流程会直接返回溢出事件并中止当前轮次，超长上下文仍需人工干预或拆分任务。
  *源码依据：[`packages/core/src/context/chatCompressionService.ts#L88-L103`](https://github.com/google-gemini/gemini-cli/blob/84cf74b131c2fce9c57d6f7aa7fff2602149b146/packages/core/src/context/chatCompressionService.ts#L88-L103)（`COLLAPSE_HISTORY_BYTE_THRESHOLD`）；[`packages/core/src/core/client.ts#L796-L802`](https://github.com/google-gemini/gemini-cli/blob/84cf74b131c2fce9c57d6f7aa7fff2602149b146/packages/core/src/core/client.ts#L796-L802)（`ContextWindowWillOverflow`）*
- 作为基于 Node\.js（\>\=20）与 React\/Ink 构建的终端应用，其 V8 堆内存自动重配置及开启容器沙箱时的子进程重拉起机制，使其冷启动耗时与常驻内存开销高于原生编译型 CLI 工具。
  *依据：经验判断*

## 4. 同类项目怎么选

### 横向定位对比

| 项目 | 架构定位与交互形态 | 协议与扩展生态 | 适用场景取舍 |
| :--- | :--- | :--- | :--- |
| **google-gemini/gemini-cli**（本项目） | 基于 Node.js + React/Ink 的终端 Agent，现主要面向 Google Cloud 企业级工作流 | 原生支持 MCP、A2A 协议、IDE 上下文同步与容器沙箱 | 适合已采购 Gemini Code Assist 企业许可、需要策略审计与沙箱隔离的团队 |
| `anthropics/claude-code` | Anthropic 官方终端编程 Agent，深度绑定 Claude 模型能力 | 支持 MCP 与自定义工具/Hooks | 适合以 Claude 系列模型为主力、追求开箱即用个人/团队编码体验的开发者 |
| `openai/codex` | OpenAI 开源终端编程 Agent，主打本地代码库理解与自动化任务执行 | 支持沙箱执行与工具调用协议 | 适合以 OpenAI 模型体系为核心的终端开发工作流 |
| `sst/opencode` | 社区驱动的开源终端 AI 编程工具，强调多模型/多后端可插拔 | 支持 LSP/MCP 集成与多提供商适配 | 适合希望自由切换不同模型厂商、避免单一生态锁定的开发者 |
| `google-gemini/gemini-api-cli` | 据本仓库 README 记载，为无状态的 Gemini API 命令行工具，而非交互式编码 Agent | 直接面向脚本、CI 与其他 Agent 暴露模型/媒体/文件分析接口 | 适合在 CI/CD 流水线或外部 Agent 中通过无状态命令调用 Gemini API |

### 选型建议

- **企业级 Google Cloud 合规场景**：若团队使用 Gemini Code Assist Standard / Enterprise 或 Code Assist for GitHub，且看重容器沙箱、策略引擎（Policy Engine）与企业管理员远程下发配置，可继续选用本项目。
- **个人免费/Google AI 订阅或 Gemini 4+ 模型用户**：据本仓库 README 明确说明，个人免费额度与 Google AI Pro/Ultra 计划已于 2026 年 6 月 18 日迁至 Antigravity CLI，且本项目未针对 Gemini 4 系列调优，此类场景应优先选择 Antigravity CLI 或其他多模型终端工具（如 `sst/opencode`）。
- **无状态脚本与 CI 集成**：若只需在自动化脚本中直接请求模型而非运行多轮交互式编程代理，选择 `google-gemini/gemini-api-cli` 更轻量。

## 5. 项目健康度

从项目根目录与 `package.json` 及 `.github/workflows/` 观察，该项目具备较高的工程化成熟度：

- **多包解耦与类型约束**：TypeScript 占比达 93%，划分为 `cli`、`core`、`a2a-server`、`sdk`、`devtools`、`vscode-ide-companion` 与 `test-utils` 等清晰工作区，并在 `preflight` 脚本中串联清理、构建、ESLint（`--max-warnings 0`）、TypeScript 联合类型检查与 CI 测试。
- **多维测试与回归防线**：覆盖单元测试（Vitest）、多沙箱模式集成测试（无沙箱 / Docker / Podman）、内存基线回归测试（`memory-tests`）、性能基线测试（`perf-tests`）与行为评估（`evals`），并配有自动化去抖（`deflake`）与每日夜间评估流水线。
- **发布与治理体系**：支持 `nightly`、`preview`、`latest` 三级 npm 发布通道，以及二进制打包（SEA）、容器沙箱镜像构建与企业管理员控制（Admin Controls）机制。

---

> **以下为源码深度解读部分**：基于本次实际精读 **9 个仓库文件（共 3644 行内容）** 生成，所有源码定位均锁定于 commit `84cf74b`。

## 6. 源码级架构与模块映射

Gemini CLI 采用典型的 Monorepo 分层架构，将终端交互壳与核心 Agent 引擎彻底解耦：

- **交互与接入层（`packages/cli`）**：负责参数解析、配置加载、工作树（Worktree）与沙箱进程重拉起（[`packages/cli/src/gemini.tsx#L723-L794`](https://github.com/google-gemini/gemini-cli/blob/84cf74b131c2fce9c57d6f7aa7fff2602149b146/packages/cli/src/gemini.tsx#L723-L794)），并根据运行模式分发至基于 React/Ink 的交互式 TUI（[`packages/cli/src/gemini.tsx#L456-L474`](https://github.com/google-gemini/gemini-cli/blob/84cf74b131c2fce9c57d6f7aa7fff2602149b146/packages/cli/src/gemini.tsx#L456-L474)）、非交互批处理流或 ACP（Agent Client Protocol）标准输入输出传输层（[`packages/cli/src/gemini.tsx#L935-L937`](https://github.com/google-gemini/gemini-cli/blob/84cf74b131c2fce9c57d6f7aa7fff2602149b146/packages/cli/src/gemini.tsx#L935-L937)）。
- **核心编排与推理层（`packages/core/src/core`）**：以 `GeminiClient` 为会话中枢（[`packages/core/src/core/client.ts#L143-L180`](https://github.com/google-gemini/gemini-cli/blob/84cf74b131c2fce9c57d6f7aa7fff2602149b146/packages/core/src/core/client.ts#L143-L180)），协调上下文压缩/历史管理、模型路由（[`packages/core/src/core/client.ts#L852-L888`](https://github.com/google-gemini/gemini-cli/blob/84cf74b131c2fce9c57d6f7aa7fff2602149b146/packages/core/src/core/client.ts#L852-L888)）、死循环检测与多轮续聊判定；单轮流式响应由 `Turn.run()` 消费并统一转为强类型事件流（[`packages/core/src/core/turn.ts#L300-L421`](https://github.com/google-gemini/gemini-cli/blob/84cf74b131c2fce9c57d6f7aa7fff2602149b146/packages/core/src/core/turn.ts#L300-L421)）。
- **工具调度与安全治理层（`packages/core/src/scheduler`、`policy`、`confirmation-bus`）**：`Scheduler` 负责工具调用的校验、批量分组与串/并行调度（[`packages/core/src/scheduler/scheduler.ts#L371-L427`](https://github.com/google-gemini/gemini-cli/blob/84cf74b131c2fce9c57d6f7aa7fff2602149b146/packages/core/src/scheduler/scheduler.ts#L371-L427)）；`MessageBus` 与 `PolicyEngine` 协同完成策略判定、Shell AST 语法审计与用户确认路由（[`packages/core/src/confirmation-bus/message-bus.ts#L111-L164`](https://github.com/google-gemini/gemini-cli/blob/84cf74b131c2fce9c57d6f7aa7fff2602149b146/packages/core/src/confirmation-bus/message-bus.ts#L111-L164)）。
- **多智能体与外部扩展层（`packages/core/src/agents`、`packages/a2a-server`、`packages/sdk`、`packages/vscode-ide-companion`）**：支持通过 `LocalAgentExecutor` 在独立工具注册表与受限派生总线中运行本地子智能体（[`packages/core/src/agents/local-executor.ts#L191-L208`](https://github.com/google-gemini/gemini-cli/blob/84cf74b131c2fce9c57d6f7aa7fff2602149b146/packages/core/src/agents/local-executor.ts#L191-L208)），并通过 MCP、A2A 服务及 IDE 伴侣插件打通外部生态。

```mermaid
flowchart LR
  CLI[packages/cli 入口与 TUI / ACP] --> Client[GeminiClient 会话中枢]
  Client --> Context[ContextManager 与压缩服务]
  Client --> Turn[Turn 流式事件解析]
  Turn --> Scheduler[Scheduler 工具调度器]
  Scheduler --> Bus[MessageBus 确认总线]
  Bus --> Policy[PolicyEngine 策略与 AST 审计]
  Scheduler --> LocalAgent[LocalAgentExecutor 子智能体]
  LocalAgent -->|derive 受限派生总线| Bus
```

## 7. 源码阅读路线

### Step 1：进程启动、沙箱重拉起与运行模式分发

入口 `main()` 依次完成 stdio 接管、配置与工作区信任加载及认证校验；若启用了沙箱且当前尚未进入沙箱环境，则先在宿主机解析目录信任再通过 `start_sandbox` 重拉起子进程，否则继续初始化扩展并分发至 ACP 客户端、非交互模式或懒加载的 React/Ink 交互界面。

**源码定位**：[`packages/cli/src/gemini.tsx#L476-L505`](https://github.com/google-gemini/gemini-cli/blob/84cf74b131c2fce9c57d6f7aa7fff2602149b146/packages/cli/src/gemini.tsx#L476-L505)（`main()`）；[`packages/cli/src/gemini.tsx#L723-L794`](https://github.com/google-gemini/gemini-cli/blob/84cf74b131c2fce9c57d6f7aa7fff2602149b146/packages/cli/src/gemini.tsx#L723-L794)（`start_sandbox`）；[`packages/cli/src/gemini.tsx#L935-L937`](https://github.com/google-gemini/gemini-cli/blob/84cf74b131c2fce9c57d6f7aa7fff2602149b146/packages/cli/src/gemini.tsx#L935-L937)（`runAcpClient`）

### Step 2：单轮前置准备：上下文压缩、溢出检查与模型路由

`GeminiClient.processTurn()` 负责每轮推理前的准备工作：检查会话轮次上限，按配置执行新上下文管理或旧版对话压缩，进行 Token 溢出预估与增量 IDE 上下文注入，随后通过模型路由与可用性策略确定本轮使用的最终模型并启动 `Turn.run()`。

**源码定位**：[`packages/core/src/core/client.ts#L698-L785`](https://github.com/google-gemini/gemini-cli/blob/84cf74b131c2fce9c57d6f7aa7fff2602149b146/packages/core/src/core/client.ts#L698-L785)（`processTurn`）；[`packages/core/src/core/client.ts#L852-L894`](https://github.com/google-gemini/gemini-cli/blob/84cf74b131c2fce9c57d6f7aa7fff2602149b146/packages/core/src/core/client.ts#L852-L894)（`getModelRouterService`）

### Step 3：流式响应解析与工具意图提取

`Turn.run()` 消费底层模型流，处理重试状态重置与 Hook 拦截事件，将思考片段（Thought）、正文文本、引用和工具调用请求拆分为强类型事件流；对于每个函数调用，会提前生成唯一的 `callId` 并构建用于界面展示的预览信息。

**源码定位**：[`packages/core/src/core/turn.ts#L300-L421`](https://github.com/google-gemini/gemini-cli/blob/84cf74b131c2fce9c57d6f7aa7fff2602149b146/packages/core/src/core/turn.ts#L300-L421)（`GeminiEventType.Finished`）；[`packages/core/src/core/turn.ts#L473-L528`](https://github.com/google-gemini/gemini-cli/blob/84cf74b131c2fce9c57d6f7aa7fff2602149b146/packages/core/src/core/turn.ts#L473-L528)（`handlePendingFunctionCall`）

### Step 4：事件驱动工具调度：批量校验与串\/并行执行

`Scheduler._startBatch()` 对一批工具调用进行预处理（将主题更新工具置顶、为连续的智能体调用分配组 ID），在 `_processNextItem()` 中先并发完成所有待校验调用的策略检查与用户确认，随后将连续的可并行工具批量并发执行，并统一推进至终态与指标上报。

**源码定位**：[`packages/core/src/scheduler/scheduler.ts#L371-L427`](https://github.com/google-gemini/gemini-cli/blob/84cf74b131c2fce9c57d6f7aa7fff2602149b146/packages/core/src/scheduler/scheduler.ts#L371-L427)（`_startBatch`）；[`packages/core/src/scheduler/scheduler.ts#L513-L600`](https://github.com/google-gemini/gemini-cli/blob/84cf74b131c2fce9c57d6f7aa7fff2602149b146/packages/core/src/scheduler/scheduler.ts#L513-L600)（`_processNextItem`）

### Step 5：循环检测兜底与自动续聊闭环

在单轮流式处理过程中，循环检测器会实时拦截重复或死循环行为并在首次触发时尝试恢复；当本轮无待执行工具且正常结束时，若未发生配额错误且未禁用检查，客户端会调用 `checkNextSpeaker()` 判断是否由模型自动续聊，形成完整的闭环。

**源码定位**：[`packages/core/src/core/client.ts#L834-L850`](https://github.com/google-gemini/gemini-cli/blob/84cf74b131c2fce9c57d6f7aa7fff2602149b146/packages/core/src/core/client.ts#L834-L850)（`loopDetector`）；[`packages/core/src/core/client.ts#L966-L1000`](https://github.com/google-gemini/gemini-cli/blob/84cf74b131c2fce9c57d6f7aa7fff2602149b146/packages/core/src/core/client.ts#L966-L1000)（`checkNextSpeaker`）

## 8. 3 个值得借鉴的工程亮点

### 亮点 1：不可信派生消息总线（Capability Attenuation）防止子智能体越权

子智能体在独立循环中运行时，若直接共享主循环消息总线，可能通过伪造 `forcedDecision` 或 `serverName` 绕过权限校验。`MessageBus.derive()` 创建标记为 `isTrusted = false` 的派生总线，在 `publish()` 阶段强制剥离 `forcedDecision`、`serverName`、`toolAnnotations` 和 `details` 字段，并强制注入/拼接 `subagent` 作用域前缀。这种能力降级（Capability Attenuation）模式让子智能体在共享同一策略引擎的前提下，天然具备不可越权的最小权限边界。

**源码定位**：[`packages/core/src/confirmation-bus/message-bus.ts#L57-L98`](https://github.com/google-gemini/gemini-cli/blob/84cf74b131c2fce9c57d6f7aa7fff2602149b146/packages/core/src/confirmation-bus/message-bus.ts#L57-L98)（`derive(subagentName: string): MessageBus`）；[`packages/core/src/confirmation-bus/message-bus.ts#L111-L132`](https://github.com/google-gemini/gemini-cli/blob/84cf74b131c2fce9c57d6f7aa7fff2602149b146/packages/core/src/confirmation-bus/message-bus.ts#L111-L132)（`TOOL_CONFIRMATION_REQUEST`）；[`packages/core/src/agents/local-executor.ts#L191-L205`](https://github.com/google-gemini/gemini-cli/blob/84cf74b131c2fce9c57d6f7aa7fff2602149b146/packages/core/src/agents/local-executor.ts#L191-L205)（`subagentMessageBus`）

### 亮点 2：Shell AST 递归拆解与 SafeRegExp 纵深防御策略引擎

传统 CLI 权限校验往往只做命令前缀或简单正则匹配，极易被 `bash -c`、管道拼接、重定向或命令替换绕过。`PolicyEngine` 一方面强制所有参数正则必须通过 `SafeRegExp` 编译以杜绝 ReDoS；另一方面对 Shell 工具引入异步 AST 解析，限制最大包装器嵌套深度（5 层），递归拆解子命令、包装器与提取出的嵌套载荷，并在发现重定向或命令替换时将 `ALLOW` 自动降级为 `ASK_USER`（非交互模式下为 `DENY`）。

**源码定位**：[`packages/core/src/policy/policy-engine.ts#L159-L170`](https://github.com/google-gemini/gemini-cli/blob/84cf74b131c2fce9c57d6f7aa7fff2602149b146/packages/core/src/policy/policy-engine.ts#L159-L170)（`assertSafeArgsPattern`）；[`packages/core/src/policy/policy-engine.ts#L551-L636`](https://github.com/google-gemini/gemini-cli/blob/84cf74b131c2fce9c57d6f7aa7fff2602149b146/packages/core/src/policy/policy-engine.ts#L551-L636)（`MAX_POLICY_WRAPPER_DEPTH`）；[`packages/core/src/policy/policy-engine.ts#L705-L757`](https://github.com/google-gemini/gemini-cli/blob/84cf74b131c2fce9c57d6f7aa7fff2602149b146/packages/core/src/policy/policy-engine.ts#L705-L757)（`stripShellWrapper`）

### 亮点 3：检索豁免与保护窗口驱动的分层历史折叠策略

长会话中工具返回的大段日志会迅速撑爆上下文与进程内存。`collapseOlderFunctionResponses` 并非一刀切截断，而是设置保护窗口（默认保留最近 3 轮工具返回完整内容），并对 `read_file`、`grep`、`glob` 等信息检索类工具在 64KB 累计预算内豁免折叠，仅将更早期的普通命令大输出压缩为 2KB 摘要并标注省略字节数，从而在降低内存压力的同时最大程度保护多步代码推理的连贯性。

**源码定位**：[`packages/core/src/context/chatCompressionService.ts#L56-L103`](https://github.com/google-gemini/gemini-cli/blob/84cf74b131c2fce9c57d6f7aa7fff2602149b146/packages/core/src/context/chatCompressionService.ts#L56-L103)（`RETRIEVAL_TOOL_NAMES_EXEMPT_FROM_COLLAPSE`）；[`packages/core/src/context/chatCompressionService.ts#L183-L214`](https://github.com/google-gemini/gemini-cli/blob/84cf74b131c2fce9c57d6f7aa7fff2602149b146/packages/core/src/context/chatCompressionService.ts#L183-L214)（`collapseOlderFunctionResponses`）
