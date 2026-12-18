# browser-use/browser-use 源码导读

> 基于 Pydantic AI 与持久化 Python REPL、通过原生 CDP 驱动云端隐身或本地浏览器的开源 AI Agent 基础设施。

- **主语言**：Python
- **领域**：大模型应用与 Agent
- **阅读难度**：进阶
- **核心入口**：`browser_use/__init__.py`, `browser_use/agent/service.py`, `browser_use/agent/loop.py`, `browser_use/repl/session.py`, `browser_use/repl/worker.py`, `browser_use/browser/browser.py`, `browser_use/mcp/cli_mcp.py`
- **同类竞品**：`microsoft/playwright`, `browserbase/stagehand`, `skyvern-ai/skyvern`
- **生成信息**：由 `google/gemini-4-hydrogen` 基于 commit `68dd14f` 生成于 2026-12-18

## 1. 一句话定位与走红背景

**一句话定位**：面向 AI Agent 的隐身浏览器基础设施与开源执行引擎，通过“模型 + 持久化 Python REPL + 原生 Chrome DevTools Protocol (CDP)”让 LLM 直接编写并执行 Python 代码来操控真实浏览器。

**项目背景与演进**：
- 仓库在 GitHub 上拥有 **123,804 Stars** 与 **13,887 Forks**（创建于 2024 年 10 月），是开源 AI 浏览器 Agent 领域关注度最高的项目之一。
- 根据项目 README 与 Release 1.0.12 说明，团队在 1.0 版本中放弃了 0.x 时代复杂的 DOM 树提取与固定 JSON Action 调度器，全面转向基于 `pydantic-ai-slim` 与 `browser-harness` 的持久化 REPL + 原生 CDP 架构，并主打在 Stealth Bench V2 等反爬评测中取得高通过率的云端隐身浏览器能力（本地浏览器不带隐身设置）。
- 除 Python 库外，项目还内置了 CLI 与以 `browser_exec` 为核心工具（另有 `browser_screenshot`、`browser_login`、`browser_feedback`）的 MCP Server（`browser-use --mcp`），可直接接入 Claude Code、Cursor 等 AI 编程客户端。

## 2. 核心架构图

`browser-use` 1.0 彻底重构了 0.x 时代的 DOM 解析与多步 JSON Action 引擎，转向**“模型 + 持久化 Python REPL + 原生 CDP”**的极简架构：

1. **入口与兼容层（`browser_use/__init__.py`、`browser_use/agent/service.py`）**
   通过 `_LAZY_IMPORTS` 按需加载核心符号 [`browser_use/__init__.py#L30-L43`](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/__init__.py#L30-L43)，同时保留 0.x API 形态的 `Agent` 类 [`browser_use/agent/service.py#L221-L250`](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/agent/service.py#L221-L250)，将配置参数、敏感数据（`sensitive_data`）、工作区与生命周期管理统一桥接到新的 Pydantic AI 循环与 REPL 引擎。

2. **Pydantic AI 推理循环与上下文治理（`browser_use/agent/loop.py`）**
   `run()` 在 `asyncio.timeout` 预算内驱动 Pydantic AI `Agent` 执行任务 [`browser_use/agent/loop.py#L1549-L1586`](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/agent/loop.py#L1549-L1586)。模型通过 `sequential=True` 的 `python` 工具逐个执行代码单元（cell） [`browser_use/agent/loop.py#L187-L221`](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/agent/loop.py#L187-L221) [`browser_use/agent/loop.py#L1453-L1453`](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/agent/loop.py#L1453-L1453)。针对长链路任务的 Token 与缓存成本，引擎实现了两项关键机制：
   - **批量截图裁剪（`_prune_images`）**：当携带截图的 tool result 超过 `PRUNE_IMAGES_AT`（20）时，一次性只保留最近 `KEEP_IMAGE_RESULTS`（2）个 tool result 中的截图，避免每次新截图都改写历史导致 Prompt Cache 失效 [`browser_use/agent/loop.py#L1291-L1316`](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/agent/loop.py#L1291-L1316)。
   - **双轨上下文压缩**：OpenAI Responses 模型走服务端压缩与 `overflow_only` 兜底，其余模型通过 `_compact()` 将早期对话归档为磁盘 JSON 并生成摘要检查点 [`browser_use/agent/loop.py#L1212-L1257`](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/agent/loop.py#L1212-L1257) [`browser_use/agent/loop.py#L1393-L1443`](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/agent/loop.py#L1393-L1443)。

3. **进程隔离的 REPL 与浏览器传输层（`browser_use/repl/session.py`、`browser_use/repl/worker.py`、`browser_use/browser/browser.py`）**
   - **父子进程 REPL**：`session.py` 启动独立子进程运行 `worker.py`，通过 `127.0.0.1` 临时端口与随机 Token 鉴权通信。环境变量经 `worker_env()` 白名单过滤，凭证类变量不会进入子进程环境（并非隔离，子进程仍可读取父进程环境） [`browser_use/repl/session.py#L78-L88`](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/repl/session.py#L78-L88)；一旦某个 cell 超时卡死，`_kill_tree()` 直接强杀整个进程树并无缝重启 REPL，而浏览器状态与磁盘文件不受影响 [`browser_use/repl/session.py#L222-L238`](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/repl/session.py#L222-L238)。
   - **浏览器与 CDP 驱动**：`Browser` 统一抽象云端隐身浏览器（`Browser()`）、本地全新 Chromium（`Browser('chromium')`）以及接管用户已打开的 Chrome（`Browser('chrome')`），底层借助 `browser-harness` 守护进程与原生 CDP 通信 [`browser_use/browser/browser.py#L1-L10`](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/browser/browser.py#L1-L10) [`browser_use/browser/browser.py#L220-L233`](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/browser/browser.py#L220-L233)。
   - **Ultrafast 模式与无痕交互高亮**：在 `mode='ultrafast'` 下，`ax.py` 注入 `bu` 辅助对象（`bu.state()`、`bu.click()`、`bu.type()`），结合 `PROBE_JS` 与 `VISIBLE_JS` 过滤掉 `opacity: 0` 等不可见文本 [`browser_use/ax.py#L93-L170`](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/ax.py#L93-L170) [`browser_use/ax.py#L174-L195`](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/ax.py#L174-L195)；`Highlighter` 则利用 Chrome DevTools `Overlay.highlightRect` 在页面 DOM 之外绘制橙色交互框，并在截图前通过 `hidden()` 自动隐藏 [`browser_use/repl/highlight.py#L26-L120`](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/repl/highlight.py#L26-L120)。

```mermaid
flowchart TD
    User["用户代码 (Python 库)"] --> Agent["Agent 门面 (agent/service.py)"]
    Agent --> Browser["Browser 控制器 (browser/browser.py)"]
    Agent --> Loop["Pydantic AI 循环 run() (agent/loop.py)"]
    Loop -->|"python 工具调用"| Session["REPL 父进程 (repl/session.py)"]
    Session -->|"127.0.0.1 + Token IPC"| Worker["REPL 子进程 (repl/worker.py)"]
    Worker -->|"ultrafast 模式"| AX["AX 树助手 bu.* (ax.py)"]
    Worker -->|"动作高亮"| Highlight["DevTools Overlay (repl/highlight.py)"]
    Worker -->|"browser-harness / cdp()"| Daemon["CDP 守护进程"]
    Daemon -->|"WSS / WebSocket"| Chrome["云端 Stealth 浏览器 / 本地 Chrome"]
```

## 3. 源码阅读路线

### Step 1：包入口与 Agent 门面初始化

`browser_use/__init__.py` 通过 `_LAZY_IMPORTS` 延迟导出 `Agent`、`Browser`、`Tools` 等核心类，并对 0.x 移除的符号给出迁移报错提示。`Agent` 类在 `browser_use/agent/service.py` 中负责接收任务、LLM、浏览器实例、敏感数据与预算配置。

**源码定位**：[`browser_use/__init__.py#L30-L43`](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/__init__.py#L30-L43)（`_LAZY_IMPORTS`）；[`browser_use/agent/service.py#L221-L250`](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/agent/service.py#L221-L250)（`Agent`）

### Step 2：Pydantic AI 循环与预算控制

`loop.py` 中的 `run()` 函数以 `asyncio.timeout` 和 `UsageLimits` 包裹 Pydantic AI 的 `agent.run()`；模型通过 `python` 工具向持久化 REPL 发送代码单元，并在接近时间或步数预算时触发 `DELIVER_NOW` 强制进入交付轮次。

**源码定位**：[`browser_use/agent/loop.py#L1549-L1614`](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/agent/loop.py#L1549-L1614)（`run`）；[`browser_use/agent/loop.py#L187-L221`](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/agent/loop.py#L187-L221)（`python`）

### Step 3：父子进程隔离的持久化 REPL

`session.py` 使用白名单过滤环境变量后拉起独立子进程 `worker.py`，通过本机回环端口和随机 Token 通信；`worker.py` 在单一命名空间内预导入 `browser-harness` 辅助函数与原生 `cdp()`，并用 `CellStats` 统计耗时、导航、下载与验证码事件。

**源码定位**：[`browser_use/repl/session.py#L78-L88`](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/repl/session.py#L78-L88)（`worker_env`）；[`browser_use/repl/worker.py#L123-L187`](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/repl/worker.py#L123-L187)（`CellStats`）

### Step 4：Ultrafast 无障碍树与可见性探测

当启用 `mode='ultrafast'` 时，`ax.py` 向 REPL 注入 `bu` 对象，利用 `PROBE_JS` 监测 DOM 变更与同源 iframe 状态，并通过 `VISIBLE_JS`（`checkVisibility({checkOpacity: true})`）过滤隐藏元素，结合 `backendNodeId` 实现快速定位与交互。

**源码定位**：[`browser_use/ax.py#L93-L170`](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/ax.py#L93-L170)（`AX_PROMPT`）；[`browser_use/ax.py#L174-L216`](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/ax.py#L174-L216)（`VISIBLE_JS`）

### Step 5：浏览器生命周期管理与 MCP 服务暴露

`browser.py` 统一封装云端隐身浏览器、本地 Chromium 与现有 Chrome 的连接及下载回收逻辑；`cli_mcp.py` 则用 `_REAPER` 子进程在服务退出时停止其启动的云端浏览器，并将同一套 `browser-harness` 执行环境暴露为标准的 MCP Server 工具（`browser_exec`、`browser_screenshot` 等）。

**源码定位**：[`browser_use/browser/browser.py#L220-L233`](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/browser/browser.py#L220-L233)（`is_cloud_cdp`）；[`browser_use/mcp/cli_mcp.py#L90-L107`](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/mcp/cli_mcp.py#L90-L107)（`MCP_GUIDE`）

## 4. 3 个值得借鉴的工程亮点

### 亮点 1：基于 Chrome DevTools Overlay 的无痕交互高亮

传统的 DOM 注入高亮会触发页面 MutationObserver 甚至被反爬脚本或模型截图捕获。`Highlighter` 通过 CDP `Overlay.highlightRect` 配合 `DOM.getContentQuads` 在浏览器合成层绘制橙色高亮框，并在独立线程异步触发与过期清理；同时提供 `hidden()` 上下文管理器，在截图前自动隐藏高亮框，确保页面脚本、无障碍树以及模型/裁判截图均完全无感。

**源码定位**：[`browser_use/repl/highlight.py#L26-L120`](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/repl/highlight.py#L26-L120)（`Highlighter`）

### 亮点 2：保护 Prompt Cache 的批量截图裁剪策略

如果每新增一张截图就删除旧截图，会导致历史消息前缀频繁变化，从而使 LLM 服务商的 Prompt Cache 全部失效。`_prune_images()` 采用阈值批处理策略：仅当携带截图的 `ToolReturnPart` 超过 `PRUNE_IMAGES_AT`（20）个时，才一次性将较早的截图替换为占位文本并仅保留最新 `KEEP_IMAGE_RESULTS`（2）个 `ToolReturnPart` 中的截图，在控制上下文上限的同时最大化缓存命中率。

**源码定位**：[`browser_use/agent/loop.py#L1291-L1316`](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/agent/loop.py#L1291-L1316)（`_prune_images`）

### 亮点 3：可强杀重建的子进程 REPL 与多编码敏感词脱敏

REPL 运行在独立子进程中，若模型生成的 Python 代码死循环或阻塞，父进程可通过 `_kill_tree()` 直接终止整个进程树并无缝重启 REPL，而浏览器和磁盘文件得以保留。同时 `secret_forms()` 会预先计算敏感数据的原文、JSON/HTML 转义、大小写、反转、Base64（含字节偏移子串）、Hex 与 URL 编码等变体，在输出、异常和检查点落盘前统一替换为 `<secret:name>`。

**源码定位**：[`browser_use/repl/session.py#L158-L205`](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/repl/session.py#L158-L205)（`secret_forms`）；[`browser_use/repl/session.py#L222-L238`](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/repl/session.py#L222-L238)（`_kill_tree`）

## 5. 选型边界与同类对比

在 AI 浏览器自动化与 Agent 基础设施领域，`browser-use/browser-use`（1.0 架构）与其他主流方案存在清晰的定位与技术路线差异：

| 维度 | `browser-use/browser-use` (1.0) | `microsoft/playwright` | `browserbase/stagehand` | `skyvern-ai/skyvern` |
| :--- | :--- | :--- | :--- | :--- |
| **核心抽象** | 模型编写 Python 代码 + 持久化 REPL + 原生 CDP | 确定性脚本 API（Locator / Page） | 自然语言动作原语（`act` / `extract` / `observe`）结合 Playwright | 视觉 + DOM 混合工作流编排与任务状态机 |
| **执行粒度** | 单个 cell 可组合多步逻辑、循环、条件判断与数据抽取 | 开发者手写确定性代码 | 单步或缓存式混合动作 | 多步骤视觉识别与表单/流程自动化 |
| **反检测与底层协议** | 直接基于原生 CDP 与 `browser-harness`，默认对接云端隐身浏览器 | 需自行配置 stealth 插件或魔改浏览器内核 | 依托 Browserbase 云端浏览器或本地 Playwright | 基于 Playwright 与视觉定位 |
| **适用场景** | 复杂多步网页探索、动态数据抓取、需要代码级灵活性与高隐身性的 Agent 任务 | 已知固定页面结构的 E2E 测试与确定性爬虫 | TypeScript/Python 应用中需要局部 AI 动作增强的混合自动化 | 偏向企业流程 RPA、跨站点表单填写与视觉驱动工作流 |

### 选型边界建议
- **选择 `browser-use/browser-use`**：当任务路径不固定、需要模型在运行时通过 Python 灵活处理循环分页/数据清洗/条件分支，或需要开箱即用的云端防封锁浏览器与 MCP（`browser-use --mcp`）集成时。
- **选择 `microsoft/playwright`**：当目标站点结构稳定、追求零 LLM 推理延迟与 100% 确定性回放（如 CI/CD 中的 E2E 回归测试）时。
- **选择 `browserbase/stagehand` 或 `skyvern-ai/skyvern`**：当团队技术栈以 TypeScript 为主且偏好原语化 SDK（Stagehand），或更看重开箱即用的视觉工作流平台（Skyvern）时。

## 6. 项目健康度

- **代码规模与测试覆盖**：核心实现集中在 `browser_use/` 下的 47 个 Python 文件中（全仓共 77 个），代码模块化程度高（`agent/`、`repl/`、`browser/`、`mcp/`、`telemetry/` 职责清晰）；仓库包含完整的 `tests/ci/` 测试套件及 `bin/lint.sh`、`bin/test.sh` 等工程化脚本。
- **文档与迁移支持**：针对从 0.x 到 1.0 的破坏性架构升级，项目不仅提供了 `MIGRATING.md`，还在 `__init__.py`、`agent/service.py` 与 `browser/browser.py` 中内置了详尽的废弃参数/方法映射表（`REMOVED`、`REMOVED_METHODS`），在运行时直接给出清晰的 1.0 替代方案提示，显著降低了升级摩擦。
- **工程健壮性**：对 Windows `SelectorEventLoop` 限制、MCP 客户端 60 秒工具超时（`CALL_SECONDS = 50.0` 分段续接机制）以及进程异常退出时的云端浏览器资源回收（`_REAPER` 守护脚本）均有专门的防御性设计。
