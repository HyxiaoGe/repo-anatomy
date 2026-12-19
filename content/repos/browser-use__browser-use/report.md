# browser-use/browser-use 项目透视与源码解读

> 面向 AI Agent 的隐身浏览器基础设施与执行引擎，让大模型在持久 Python REPL 中直接通过原始 CDP 驱动云端或本地浏览器。

- **主语言**：Python
- **领域**：大模型应用与 Agent
- **适用场景**：需要通过大模型自主编排多步网页操作、应对强反爬网站或需要兼顾云端隐身浏览器与本地 Chrome 控制的开发者与 AI 应用团队。
- **源码阅读难度**：进阶
- **核心入口**：`browser_use/agent/service.py`, `browser_use/agent/loop.py`, `browser_use/repl/session.py`, `browser_use/repl/worker.py`, `browser_use/browser/browser.py`
- **同类竞品**：`microsoft/playwright`, `puppeteer/puppeteer`
- **生成信息**：由 `google/gemini-4-hydrogen` 基于 commit `68dd14f` 生成于 2026-12-19

## 1. 它是干嘛的与走红背景

`browser-use` 解决了传统 AI 浏览器 Agent 面临的两大核心痛点：**固定动作枚举表达能力受限（每步都要等大模型往返）**以及**本地自动化极易被网站反爬机制拦截**。

在 1.0 版本中，项目从早期的“DOM 树序列化 + 固定动作调度器”彻底转向**代码即动作（Code-as-Action）**：由大模型直接编写 Python 代码在持久化的 REPL 进程中运行，并直连 Chrome DevTools Protocol（CDP）。同时，项目默认对接具备反检测、代理轮换和验证码处理能力的 Browser Use Cloud 隐身浏览器（也支持一键切换本地 Chromium 或附着用户已打开的 Chrome）。根据仓库 README 披露，该方案在 Stealth Bench V2、BrowserArena 等隐身评测中位居前列（社区标星超 12 万，Fork 超 1.3 万）。

### 上手体感

使用默认云端浏览器与默认网关模型运行一个网页信息采集任务（需先通过 `browser-use login` 或 `BROWSER_USE_API_KEY` 完成鉴权；也可传入自有 `llm` 与本地 `Browser('chromium')`）。

```python
from browser_use import Agent

agent = Agent('Find the number of stars of the following repos: browser-use, playwright, stagehand, react, nextjs')
result = agent.run_sync()
print(result.final_result())
```

*原样摘自：[`examples/simple.py#L10-L14`](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/examples/simple.py#L10-L14)（`Agent`）*

## 2. 核心工作原理

```mermaid
flowchart LR
    U["用户任务与配置"] --> A["主控循环 (Agent)"]
    A -->|"生成 Python 代码单元"| R["独立持久 REPL 子进程"]
    R -->|"调用封装助手或原始 CDP"| B["浏览器 (云端隐身 / 本地 Chrome)"]
    B -->|"页面状态、文本、截图"| R
    R -->|"脱敏与截断后的执行输出"| A
    A -->|"达到完成条件或预算上限"| F["交付最终结果 (可选后置裁判校验)"]
```

### 核心工作机制
1. **模型写代码而非选动作**：收到任务后，大模型不再受限于固定的“点击/输入”工具列表，而是直接编写一段 Python 代码（cell），在一个**持久化的 Python 会话**中执行，变量与工作区文件在多步之间保持存活。
2. **直连底层浏览器协议**：REPL 子进程内预装了 `browser-harness` 浏览器辅助函数与原始 Chrome DevTools Protocol（CDP）接口；若显式启用 `ultrafast` 模式（或使用特定的快速网关模型别名），还会注入轻量级无障碍树助手以加速页面读取与交互。
3. **跨重启与预算兜底**：单步代码执行超时会触发子进程树强杀与重启，但浏览器实例和磁盘上的检查点文件不会丢失；当整体步数或时间接近上限时，循环会切换为“仅交付轮次”，要求模型汇总已有证据直接收尾。
4. **敏感信息脱敏与可视化隔离**：用户传入的敏感凭据仅在输入表单时按需填写，在输出文本、日志及历史记录中会被自动替换为占位符；操作元素的高亮框通过浏览器 DevTools 覆盖层绘制在 DOM 之外，网页脚本和模型截图均不可见。

## 3. 真本事与适用边界

### 真本事

- 持久 REPL 子进程与可强杀恢复机制：模型在单次响应中即可通过 Python 编写多步交互与数据提取逻辑，无需每步往返 LLM；子进程超时后可连根强杀整个进程树并自动重启，同时保留浏览器会话与工作区检查点文件，单步卡死不会导致整个任务崩溃。
  *源码依据：[`browser_use/agent/loop.py#L187-L221`](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/agent/loop.py#L187-L221)（`async def python`）；[`browser_use/repl/session.py#L470-L501`](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/repl/session.py#L470-L501)（`async def call`）；[`browser_use/repl/session.py#L222-L238`](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/repl/session.py#L222-L238)（`def _kill_tree`） · → 源码 Step 3 · → 亮点 3*
- 页面完全无感知的动作高亮：借助 Chrome DevTools `Overlay.highlightRect` 与 `Page.createIsolatedWorld` 在页面 DOM 之外绘制橙色操作框，并在截图前自动临时隐藏，既方便人工实时旁观，又避免被网页脚本侦测或污染模型视觉输入。
  *源码依据：[`browser_use/repl/highlight.py#L26-L120`](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/repl/highlight.py#L26-L120)（`class Highlighter`） · → 亮点 2*
- 完善的工业级长程运行控制：内置超时前强制预留交付轮次（`delivery_at`）、分模型后端的服务端\/客户端上下文压缩（`Compaction`）以及延迟批量截图裁剪（`PRUNE_IMAGES_AT`），有效防止长任务上下文溢出并保护 Prompt Cache 命中率。
  *源码依据：[`browser_use/agent/loop.py#L1004-L1069`](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/agent/loop.py#L1004-L1069)（`class Compaction`）；[`browser_use/agent/loop.py#L88-L93`](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/agent/loop.py#L88-L93)（`PRUNE_IMAGES_AT`）；[`browser_use/agent/loop.py#L169-L176`](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/agent/loop.py#L169-L176)（`def delivery_at`） · → 源码 Step 5 · → 亮点 1*
- 精细的多形态凭据脱敏：`secret_forms()` 会预先计算敏感字符串的 JSON 转义、HTML 转义、大小写、Base64（含偏移切片）、Hex 及 URL 编码等变体，在日志、工具返回及最终结果中自动替换为 `<secret:name>` 占位符。
  *源码依据：[`browser_use/repl/session.py#L158-L205`](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/repl/session.py#L158-L205)（`def secret_forms`）*

### 局限与不适用边界

- 安全隔离与脱敏机制并非真正沙箱：模型生成的 Python 代码以当前用户权限运行，仍可读取本地文件或父进程环境变量；`sensitive_data` 脱敏无法阻止页面截图或 `js()` 回显已输入的值；`DomainRules` 也仅拦截浏览器主文档导航，不限制页面子资源请求或 REPL 内 Python 自身的网络访问。
  *源码依据：[`browser_use/repl/session.py#L6-L13`](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/repl/session.py#L6-L13)（`sensitive_data`）；[`browser_use/repl/session.py#L186-L189`](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/repl/session.py#L186-L189)（`def redact`）；[`browser_use/domains.py#L16-L20`](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/domains.py#L16-L20)（`Guard`）*
- `Agent()` 与 `Browser()` 默认连接 Browser Use Cloud 云端浏览器及网关模型（`bu-4.0`），依赖 `BROWSER_USE_API_KEY` 计费运行；若需访问内网或 `localhost` 服务，或希望离线免费运行，必须显式传入本地 `Browser('chromium')` \/ `Browser('chrome')` 与自有 `llm`。
  *源码依据：[`browser_use/browser/browser.py#L588-L610`](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/browser/browser.py#L588-L610)（`def __init__`）；[`browser_use/browser/browser.py#L679-L686`](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/browser/browser.py#L679-L686)（`self.use_cloud`）；[`browser_use/agent/service.py#L373-L378`](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/agent/service.py#L373-L378)（`LOCAL_TARGET`）*
- 并发与会话共享存在明确限制：源码强制一个 `Browser` 实例同一时间只能服务一个运行中的 `Agent`；在 `ultrafast` 模式下，多个 Agent 也不应共享同一个 `browser-harness` 守护进程，否则会互相抢占消费全局 CDP 事件缓冲区。
  *源码依据：[`browser_use/ax.py#L5-L10`](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/ax.py#L5-L10)（`BU_NAME`）；[`browser_use/agent/service.py#L462-L468`](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/agent/service.py#L462-L468)（`Browser`）*
- 由于 1\.0 版本让大模型直接编写并执行 Python 代码，任务成功率对模型的代码生成与纠错能力较为敏感，面对复杂异步 DOM 或动态页面时，较弱的模型更容易写出报错或死循环的 cell。
  *依据：经验判断*

## 4. 同类项目怎么选

在 AI 浏览器自动化与 Agent 基础设施领域，选型主要取决于**执行范式（代码生成 vs 预设动作）**以及**环境形态（云端隐身托管 vs 本地自建）**：

| 维度 | `browser-use/browser-use` (1.0) | `microsoft/playwright` / `puppeteer/puppeteer` | 传统固定动作型浏览器 Agent（含 0.x 版 `browser-use`） |
| :--- | :--- | :--- | :--- |
| **核心定位** | 面向 AI Agent 的隐身浏览器基础设施与 REPL+CDP 执行引擎 | 通用浏览器自动化测试与控制底层库（非 Agent 框架） | 基于大模型结构化输出枚举动作（点击/输入/滚动）的 Agent |
| **驱动与协议** | 模型直接编写 Python 调用 `browser-harness` 与原始 CDP | 开发者手写确定性 JS/Python 脚本调用框架 API | 框架将 DOM 序列化为状态树，模型每步选一个预设工具调用 |
| **多步执行效率** | 高：单次模型响应可在持久 REPL 中连续执行多行逻辑与条件判断 | 极高（无 LLM 往返延迟），但无法自主应对未知页面变化 | 较低：通常每 1 个或少数几个固定动作就需要一次 LLM 推理往返 |
| **反爬与部署** | 默认对接云端隐身浏览器（按需付费），也支持本地 Chrome/Chromium | 纯本地/自建集群驱动，反检测与代理需自行集成 | 依赖底层驱动（如 Playwright），本地运行易触发风控 |
| **控制粒度与稳定性** | 模型具备完整 Python 与原始 CDP 能力，但对模型代码能力要求较高 | 完全确定性、类型安全，适合回归测试与固定爬虫 | 受限于框架封装的动作集，复杂交互容易受限于选择器/DOM 解析 |

### 选型建议
- **需要处理复杂动态网页、绕过强风控或快速构建通用 Web Agent**：优先选用 `browser-use/browser-use`（结合其云端浏览器或本地 `Browser('chromium')`），利用持久 REPL 让模型一次性编排多步提取与交互逻辑。
- **目标网站结构固定、追求零 LLM 延迟与 100% 确定性**：直接使用 `microsoft/playwright` 或 `puppeteer/puppeteer` 编写传统自动化脚本更为稳妥且成本极低。
- **已有基于 `browser-use` 0.x 的重度定制**：1.0 版本已移除大量 0.x 专属参数（如 `planner_llm`、`use_vision` 细节调优等），升级前需评估工作流向 Python REPL 模式的迁移成本。

## 5. 项目健康度

- **工程规范与质量保障**：仓库配备完整的 `pyproject.toml`（要求 Python `>=3.11`）、`ruff` 静态检查配置（启用了 `ASYNC`、`FAST`、`PLE` 等规则）、`codespell` 拼写检查以及 `.pre-commit-config.yaml` 和 `.github/workflows/` 下的 CI 测试与发布流水线。
- **测试覆盖**：`tests/ci/` 目录下包含针对 Agent 循环、CLI、域名守卫、高亮绘制、验证码、上下文压缩及裁判机制的专项测试。
- **版本演进清晰**：1.0.12 为架构大改版后的活跃迭代版本，源码中保留了对 0.x 废弃 API 的显式报错提示与 `MIGRATING.md` 迁移指南，降低了旧用户的排查成本。

---

> **以下为源码深度解读部分**：基于本次实际精读 **10 个仓库文件（共 3022 行内容）** 生成，所有源码定位均锁定于 commit `68dd14f`。

## 6. 源码级架构与模块映射

`browser-use` 1.0 摒弃了 0.x 版本的重型 DOM 序列化与单步动作枚举引擎，重构为**“Pydantic AI 循环 + 独立持久 Python REPL 子进程 + 原始 CDP 守护进程（`browser-harness`）”**三层架构：

```mermaid
flowchart TB
    subgraph Parent["主进程 (Agent 与 Pydantic AI 循环)"]
        A["Agent (service.py)"] --> B["build_agent / run (loop.py)"]
        B --> C["Compaction / 预算与交付守卫"]
        B --> D["python 工具函数"]
    end

    subgraph IPC["环回 TCP + Token 鉴权"]
        D <-->|"JSON 行协议 (session.py)"| E["Repl 子进程管理器"]
    end

    subgraph Worker["独立子进程 (worker.py)"]
        E <--> F["持久 Python 命名空间"]
        F --> G["ax.py (ultrafast bu 助手)"]
        F --> H["Highlighter (DevTools Overlay)"]
        F --> I["browser-harness 辅助函数与 cdp()"]
    end

    I <-->|"WebSocket / CDP"| J["本地或云端 Chrome"]
```

### 核心模块映射
- **编排与入口层 (`browser_use/agent/service.py`)**：`Agent` 类负责配置校验、0.x 废弃参数拦截（`REMOVED` / `IGNORED`）、凭据预检（`preflight`）、生命周期管理与后置裁判（`_judge`）。
- **执行循环与上下文管理 (`browser_use/agent/loop.py`)**：基于 `pydantic_ai.Agent` 构建循环，定义 `python` 串行工具、交付校验（`check_split_delivery`）、预算控制（`Session.delivery_at`）及服务端/客户端上下文压缩（`LazyCompaction` / `Compaction`）。
- **沙箱化（可强杀）REPL 通道 (`browser_use/repl/session.py` & `worker.py`)**：`Repl` 以独立进程组（或 Windows Job Object）启动 `worker.py`，通过 `127.0.0.1` 随机端口与随机 token 握手通信，提供 `sensitive_data` 表单级脱敏（`secret_forms` / `redact_forms`）与超时强杀重启能力。
- **浏览器连接与域名守卫 (`browser_use/browser/browser.py` & `domains.py`)**：`Browser` 统一封装云端浏览器（默认）、本地独立 Chromium（`Browser('chromium')`）以及附着用户已打开的 Chrome（`Browser('chrome')`）三种模式；`DomainRules` 负责在辅助函数、CDP 主文档请求及 cell 结束清扫三个层面执行域名限制。
- **轻量交互与视觉增强 (`browser_use/ax.py` & `repl/highlight.py`)**：`ultrafast` 模式下注入 `bu` 无障碍树助手（`AX_PROMPT`）；`Highlighter` 通过 CDP `Overlay.highlightRect` 与隔离世界（`Page.createIsolatedWorld`）实现页面无感知的动作高亮。
- **MCP 服务接口 (`browser_use/mcp/cli_mcp.py`)**：通过 `browser-use --mcp` 将同一套 Python 执行能力包装为 `browser_exec` 工具，供外部 AI 客户端调用，并在 50 秒（`CALL_SECONDS`）时主动返回运行中状态以防止客户端超时断开。

## 7. 源码阅读路线

### Step 1：Agent 初始化与运行前预检流程

`Agent.__init__` 负责参数校验（拦截 0.x 废弃选项）、解析模型与 `mode`（仅 `bu-fast`/`bu-ultrafast` 默认或显式指定时启用 `ultrafast`）。`Agent.run()` 在加锁防并发后进入 `_run()`：依次完成凭据/模型预检（`preflight`，避免无效启动计费云浏览器）、初始化工作区目录、调用 `browser.start()` 拉起浏览器守护进程，并创建 `Repl` 与 `Session` 后交由 `loop.run()` 执行。

**源码定位**：[`browser_use/agent/service.py#L244-L330`](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/agent/service.py#L244-L330)（`def __init__`）；[`browser_use/agent/service.py#L452-L584`](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/agent/service.py#L452-L584)（`async def run`）

### Step 2：Pydantic AI 主循环组装与预算兜底

`build_agent()` 基于 `pydantic_ai.Agent` 组装核心推理循环，按模型后端类型（OpenAI Responses、ChatCompletions 或 Anthropic/Google）分别配置推理强度、重试次数与压缩能力（`LazyCompaction` 或 `Compaction`），并注册串行执行的 `python` 工具。`loop.run()` 则套上 `asyncio.timeout` 运行总预算，在超时或步数耗尽时兜底读取 `partial.json` 或最后文本并统一脱敏返回 `AgentHistoryList`。

**源码定位**：[`browser_use/agent/loop.py#L1372-L1475`](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/agent/loop.py#L1372-L1475)（`def build_agent`）；[`browser_use/agent/loop.py#L1549-L1614`](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/agent/loop.py#L1549-L1614)（`async def run`）

### Step 3：python 工具调度与 REPL IPC 通信

模型调用 `python` 工具时，`loop.py` 会先扣减交付预留时间（`delivery_at`），再通过 `Repl.call()` 加锁发送代码到独立子进程执行。若遇到 `BrowserConnectionLost`，`Repl.call()` 会尝试触发 `reattach()` 重连浏览器守护进程；若定义了域名规则，则在每次 cell 结束后调用 `after_cell()` 清扫违规标签页，最后对输出和错误文本统一执行 `redact()` 脱敏。

**源码定位**：[`browser_use/agent/loop.py#L187-L221`](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/agent/loop.py#L187-L221)（`async def python`）；[`browser_use/repl/session.py#L470-L501`](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/repl/session.py#L470-L501)（`async def call`）

### Step 4：持久 REPL Worker 与 Ultrafast 无障碍树模式

`worker.py` 在独立进程中维护持久 Python 命名空间，预导入 `browser-harness` 辅助函数、原始 `cdp()` 及截图、验证码、TOTP 等工具，同时用 `CellStats` 统计页面导航与下载事件。若处于 `ultrafast` 模式，`ax.py` 会向系统提示词追加 `AX_PROMPT` 并注入 `bu` 对象，提供基于 Chrome `backendNodeId` 的无障碍树读取与自动等待交互能力。

**源码定位**：[`browser_use/repl/worker.py#L123-L250`](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/repl/worker.py#L123-L250)（`class CellStats`）；[`browser_use/ax.py#L93-L103`](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/ax.py#L93-L103)（`AX_PROMPT`）

### Step 5：长程运行的上下文压缩与溢出恢复

对于不支持服务端自动压缩的模型，`Compaction.prepare_model_request()` 会在上下文超过 `max_context_chars` 的 75% 或窗口 65% 时，将早期对话压缩为单条摘要检查点（保留原始 `session.messages` 供统计与后续任务使用）；当发生上下文超限错误（`ModelContextWindowExceededError`）时，`on_model_request_error()` 会触发一次紧急压缩并重试请求。

**源码定位**：[`browser_use/agent/loop.py#L1004-L1069`](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/agent/loop.py#L1004-L1069)（`class Compaction`）

### Step 6：Browser 多后端管理与域名规则标准化

`Browser` 统一抽象了云端浏览器（默认）、本地独立 Chromium 及附着用户已打开的 Chrome 三种后端，并在 `start()` 中按需注入 `BU_DOMAINS` 规则与标签页追踪文件。`DomainRules` 结合 WHATWG URL 规范对主机名（含 Punycode、IPv4 变形与路径点段）进行标准化匹配，防止类似 `example.com.evil.com` 或路径穿越绕过限制。

**源码定位**：[`browser_use/browser/browser.py#L733-L755`](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/browser/browser.py#L733-L755)（`async def start`）；[`browser_use/browser/browser.py#L588-L686`](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/browser/browser.py#L588-L686)（`def __init__`）；[`browser_use/domains.py#L197-L200`](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/domains.py#L197-L200)（`class DomainRules`）

## 8. 3 个值得借鉴的工程亮点

### 亮点 1：延迟批量裁剪截图以保护 Prompt Cache 命中率

在多步视觉 Agent 中，若每次收到新截图就删除历史消息里的旧图片，会导致发往 LLM 的消息前缀每步都在变化，从而彻底击穿服务端的 Prompt Cache（源码注释记录在某次基准测试中这导致 27.8M 输入 Token 仅有 1.6M 命中缓存）。`loop.py` 采取延迟批处理策略：允许截图在工具结果中累积，直到超过 `PRUNE_IMAGES_AT`（20 条）时才一次性清理，仅保留最新的 `KEEP_IMAGE_RESULTS`（2 条）图片，在控制请求体积的同时最大化保留长程会话的缓存命中率。

**源码定位**：[`browser_use/agent/loop.py#L88-L93`](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/agent/loop.py#L88-L93)（`PRUNE_IMAGES_AT`）

### 亮点 2：基于 DevTools Overlay 与隔离世界的零侵入高亮

传统通过注入 DOM 元素实现的高亮框容易被网页的 `MutationObserver` 侦测，甚至污染页面布局或被带入给模型看的截图中。`Highlighter` 改用 Chrome DevTools 原生渲染覆盖层 `Overlay.highlightRect` 绘制橙色框，在需要读取焦点元素时通过 `Page.createIsolatedWorld` 创建隔离世界执行 JS，确保页面脚本完全无法感知；同时使用递增 `generation` 编号防止异步绘制线程覆盖新动作，并在截图前通过 `hidden()` 上下文管理器临时隐藏高亮框，保证模型与裁判看到的画面干净无遮挡。

**源码定位**：[`browser_use/repl/highlight.py#L26-L120`](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/repl/highlight.py#L26-L120)（`class Highlighter`）

### 亮点 3：可连根强杀的独立 REPL 进程树与状态持久化分离

模型生成的 Python 代码可能出现死循环或产生失控的子进程。`Repl` 将代码执行隔离在独立子进程中（POSIX 下通过 `start_new_session` 建立独立进程组，Windows 下绑定 Job Object），主进程仅通过环回 TCP 与随机 64 位十六进制 token 鉴权通信。一旦单步超时，`_kill_tree` 会连根强杀整个进程树并重启新的 worker；而浏览器状态、工作区磁盘文件及 `partial.json` 进度检查点均独立于 worker 存活，从而让 Agent 在单个代码单元崩溃或超时后仍可无缝续跑。

**源码定位**：[`browser_use/repl/session.py#L222-L238`](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/repl/session.py#L222-L238)（`def _kill_tree`）；[`browser_use/repl/session.py#L361-L452`](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/repl/session.py#L361-L452)（`async def _start`）；[`browser_use/repl/session.py#L470-L501`](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/repl/session.py#L470-L501)（`async def call`）
