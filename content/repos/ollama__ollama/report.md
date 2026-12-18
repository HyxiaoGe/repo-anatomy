# ollama/ollama 源码导读

> 面向本地与云端开源大模型的推理运行时与服务端引擎，基于 Go 编排模型调度、多协议 API 网关与多后端 Runner。

- **主语言**：Go
- **领域**：大模型应用与 Agent / AI 与机器学习
- **阅读难度**：进阶
- **核心入口**：`main.go`, `cmd/cmd.go`, `server/sched.go`, `llm/server.go`, `llm/llama_server.go`
- **同类竞品**：`ggml-org/llama.cpp`
- **生成信息**：由 `google/gemini-4-hydrogen` 基于 commit `f15458b` 生成于 2026-12-18

## 1. 一句话定位与走红背景

Ollama 是当前开源社区最具影响力的本地大模型运行与编排引擎之一。根据 GitHub 元数据，项目创建于 2023 年 6 月，已累计获得超过 190,500 Stars 与 19,600 Forks，最新版本覆盖 `v0.40.x` 系列。

它的走红源于将原本繁琐的本地推理链路（模型权重下载、量化格式转换、GPU 驱动适配、Prompt 模板渲染与 HTTP 服务暴露）封装为类似 Docker 的极简体验（`ollama pull` / `ollama run`）。随着生态演进，Ollama 已从单一的命令行推理工具扩展为完整的模型运行时平台：支持 macOS、Windows、Linux 与 Docker 部署，提供官方 Python/JS SDK，提供 OpenAI 与 Anthropic 兼容接口，并内置 `ollama launch` 集成能力，可直接驱动 Claude Code、Codex、OpenClaw 等编码与个人 AI Agent 应用。

## 2. 核心架构图

Ollama 采用“Go 控制面 + 多后端推理子进程”的分层架构，将模型分发、API 网关、显存调度与底层张量计算清晰解耦：

```mermaid
flowchart TD
    CLI["CLI 与 TUI 入口 (main.go / cmd/cmd.go)"] -->|"启动服务或发送请求"| HTTP["HTTP 网关与协议层 (server/routes.go)"]
    App["桌面端应用 (app/)"] -->|"本地托管服务"| HTTP
    SDK["外部客户端 / Agent (OpenAI / Anthropic 兼容)"] --> HTTP
    HTTP -->|"路由分发与参数解析"| Sched["资源调度器 Scheduler (server/sched.go)"]
    Sched -->|"探测硬件与显存"| Discover["硬件发现 (discover/)"]
    Sched -->|"管理生命周期与并发"| LlmIf["推理后端抽象 LlamaServer (llm/server.go)"]
    LlmIf -->|"HTTP / 子进程通信"| Llama["llama-server Runner (llm/llama_server.go)"]
    LlmIf -->|"safetensors 模型路径"| MLX["MLX Runner (mlxrunner/)"]
    Sched -.->|"解析模型元信息"| GGUF["GGUF / Manifest 解析 (fs/gguf/ / manifest/)"]
```

### 核心层次说明
1. **入口与交互层**：`main.go`（[`main.go#L11-L13`](https://github.com/ollama/ollama/blob/f15458bf676886a48e2d8792f8cf6735fae19794/main.go#L11-L13)）通过 Cobra 初始化根命令，在 `cmd/cmd.go`（[`cmd/cmd.go#L62-L91`](https://github.com/ollama/ollama/blob/f15458bf676886a48e2d8792f8cf6735fae19794/cmd/cmd.go#L62-L91)）中注入基于 Bubbletea 的 TUI 选择器与交互组件，同时 `app/` 目录提供 macOS/Windows 桌面端托盘、WebView 界面与自动更新能力。
2. **HTTP 网关与协议兼容层**：`server/routes.go` 基于 Gin 注册 `/api/chat`、`/api/generate`、`/api/embed`、`/api/pull` 等原生端点，并结合 `openai/` 与 `anthropic/` 包提供生态兼容协议，使外部 Agent 工具（如 Claude Code、Codex、OpenCode）可无缝接入。
3. **调度与资源管理层**：`server/sched.go` 中的 `Scheduler`（[`server/sched.go#L60-L82`](https://github.com/ollama/ollama/blob/f15458bf676886a48e2d8792f8cf6735fae19794/server/sched.go#L60-L82)）通过通道队列协调待处理请求（`pendingReqCh`）、已完成请求（`finishedReqCh`）和过期卸载事件（`expiredCh`）。它负责计算模型显存/内存占用、按 GPU 数量限制并发模型数，并在显存不足时触发淘汰重试。
4. **推理引擎与硬件抽象层**：`llm/server.go` 定义了统一的 `LlamaServer` 接口（[`llm/server.go#L59-L78`](https://github.com/ollama/ollama/blob/f15458bf676886a48e2d8792f8cf6735fae19794/llm/server.go#L59-L78)）。对于 GGUF 模型，`llm/llama_server.go` 将上游 `llama-server` 封装为受控子进程，通过本地 HTTP 接口执行 `/completion`、`/v1/chat/completions` 与 Embedding；对于 safetensors 格式模型（`IsMLX()`）则路由至 `mlxrunner/`（macOS arm64 默认启用，其他平台可用 CUDA 后端）。

## 3. 源码阅读路线

### Step 1：程序入口与 CLI\/TUI 绑定

从 `main.go` 进入 `cmd.NewCLI()`，随后阅读 `cmd/cmd.go` 的初始化逻辑，了解 Cobra 子命令体系如何与 Bubbletea TUI 选择器、确认框和加载动画完成绑定。

**源码定位**：[`main.go#L11-L13`](https://github.com/ollama/ollama/blob/f15458bf676886a48e2d8792f8cf6735fae19794/main.go#L11-L13)（`main`）；[`cmd/cmd.go#L62-L91`](https://github.com/ollama/ollama/blob/f15458bf676886a48e2d8792f8cf6735fae19794/cmd/cmd.go#L62-L91)（`DefaultSingleSelector`）

### Step 2：核心调度器与状态机初始化

深入 `server/sched.go` 中的 `LlmRequest` 与 `Scheduler` 结构体，理解服务如何通过通道机制管理请求排队、模型热加载、GPU 设备发现（`discover.GPUDevices`）与显存回收。

**源码定位**：[`server/sched.go#L32-L82`](https://github.com/ollama/ollama/blob/f15458bf676886a48e2d8792f8cf6735fae19794/server/sched.go#L32-L82)（`Scheduler`）；[`server/sched.go#L123-L139`](https://github.com/ollama/ollama/blob/f15458bf676886a48e2d8792f8cf6735fae19794/server/sched.go#L123-L139)（`InitScheduler`）

### Step 3：推理后端接口抽象

阅读 `llm/server.go` 中的 `LlamaServer` 接口定义与 `NewLlamaServer` 工厂函数，掌握控制面如何将生命周期管理、Tokenize、Chat、Completion 与 Embedding 统一抽象到推理后端之上。

**源码定位**：[`llm/server.go#L59-L87`](https://github.com/ollama/ollama/blob/f15458bf676886a48e2d8792f8cf6735fae19794/llm/server.go#L59-L87)（`LlamaServer`）；[`llm/server.go#L105-L119`](https://github.com/ollama/ollama/blob/f15458bf676886a48e2d8792f8cf6735fae19794/llm/server.go#L105-L119)（`NewLlamaServer`）

### Step 4：llama\-server 子进程封装与参数适配

从 `llm/llama_server.go` 顶部注释了解 Ollama 的双路径对话策略（Go 模板渲染走 `/completion` vs 上游模板走 `/v1/chat/completions`），并结合参数裁剪函数理解 Go 层如何为底层 `llama-server` 子进程兜底。

**源码定位**：[`llm/llama_server.go#L1-L15`](https://github.com/ollama/ollama/blob/f15458bf676886a48e2d8792f8cf6735fae19794/llm/llama_server.go#L1-L15)（`llama-server`）；[`llm/llama_server.go#L94-L136`](https://github.com/ollama/ollama/blob/f15458bf676886a48e2d8792f8cf6735fae19794/llm/llama_server.go#L94-L136)（`LlamaServerBatch`）

## 4. 3 个值得借鉴的工程亮点

### 亮点 1：单加载锁与多模型并发复用调度模型

`Scheduler` 使用 `pendingReqCh`、`finishedReqCh` 与 `expiredCh` 构建异步事件循环，并用 `loadedMu` 精确控制并发边界：同一时刻只允许 `activeLoading` 串行加载（或驱逐旧模型后加载）一个模型，但已存在于 `loaded` 映射表中的模型可被多个请求并行复用。此外，`schedulerModelKey` 通过优先使用 `ModelPath`、以 `\x00` 拼接分片路径 `ModelShardPaths`、回退至 `ManifestDigest` 的多层键生成策略，避免了分片模型与 safetensors 多清单模型在缓存键上的冲突。

**源码定位**：[`server/sched.go#L60-L82`](https://github.com/ollama/ollama/blob/f15458bf676886a48e2d8792f8cf6735fae19794/server/sched.go#L60-L82)（`Scheduler`）；[`server/sched.go#L145-L169`](https://github.com/ollama/ollama/blob/f15458bf676886a48e2d8792f8cf6735fae19794/server/sched.go#L145-L169)（`schedulerModelKey`）

### 亮点 2：无头环境安全的 TUI 钩子注入与 Context Shift 共享策略

在 CLI 层，`cmd/cmd.go` 通过在 `init()` 中覆盖 `launch.DefaultSingleSelector` 等钩子函数，将交互逻辑与 TUI 渲染解耦，并在 `runTUISingleSelector` 中显式校验标准输入输出是否为终端，避免在无头（headless）或管道模式下卡死。在调度层，`resolveContextShift` 与 `launchContextShift` 区分了“Runner 启动能力”与“单次请求开关”——启动时忽略 `shift:false`，使不同偏好的客户端可共享同一 Runner 实例，同时自动对携带多模态 `ProjectorPaths` 或 `deepseek2` 架构的模型禁用 Context Shift。

**源码定位**：[`cmd/cmd.go#L93-L103`](https://github.com/ollama/ollama/blob/f15458bf676886a48e2d8792f8cf6735fae19794/cmd/cmd.go#L93-L103)（`runTUISingleSelector`）；[`server/sched.go#L171-L200`](https://github.com/ollama/ollama/blob/f15458bf676886a48e2d8792f8cf6735fae19794/server/sched.go#L171-L200)（`launchContextShift`）

### 亮点 3：Go 主控与 llama\-server 子进程的语义对齐及日志脱敏

Ollama 并非简单透传参数给上游 `llama-server`，而是在 Go 包装层做了细致的语义对齐与安全防护：`boundedNumPredict` 将开放式 `num_predict=-1` 映射为 `10 * numCtx` 的有界预算；`llamaServerRepeatLastN` 将 `-1` 转换为 `numCtx` 以防止上游拒绝负数；`LlamaServerBatch` 为全上下文决策头（`decision.block_count`）预留额外批处理显存（`LlamaServerBatchMemory`）。同时，`llm/server.go` 中的 `filteredEnv` 在输出子进程环境日志时，会自动匹配 `KEY`/`TOKEN`/`SECRET` 等关键字并将敏感值脱敏为 `[redacted]`。

**源码定位**：[`llm/llama_server.go#L94-L145`](https://github.com/ollama/ollama/blob/f15458bf676886a48e2d8792f8cf6735fae19794/llm/llama_server.go#L94-L145)（`boundedNumPredict`）；[`llm/server.go#L24-L57`](https://github.com/ollama/ollama/blob/f15458bf676886a48e2d8792f8cf6735fae19794/llm/server.go#L24-L57)（`filteredEnv`）

## 5. 选型边界与同类对比

| 维度 | Ollama (`ollama/ollama`) | `ggml-org/llama.cpp` | vLLM | LM Studio |
| :--- | :--- | :--- | :--- | :--- |
| **核心定位** | 本地/私有化大模型运行时、分发与调度平台 | 底层 C/C++ 张量推理引擎与基础 Server | 面向高吞吐生产集群的分布式推理引擎 | 面向桌面用户的图形化本地模型运行工具 |
| **模型管理** | 内置 Registry 拉取、Modelfile 定制、Manifest 校验 | 可用 `-hf` 直接从 Hugging Face 下载 GGUF，也可手动管理本地文件路径 | 依赖 Hugging Face 权重目录与手动配置 | 内置图形化搜索与下载 |
| **多模型调度** | 内置 `Scheduler` 自动按显存加载、保活到期卸载，显存不足时优先驱逐空闲且保活时长最短的模型 | 单进程通常绑定单个模型 | 专注单集群固定模型的高并发 PagedAttention | 支持多模型加载，偏重 GUI 手动管理 |
| **接口生态** | 原生 REST API + OpenAI/Anthropic 兼容 + CLI Agent 启动器 | 基础 HTTP Server 与 OpenAI 子集 | 完整 OpenAI 兼容 API | 本地 OpenAI 兼容 Server |

### 选型建议
- **选择 Ollama**：适合个人工作站、边缘设备及研发团队快速搭建私有 LLM 服务，尤其是需要频繁切换多种模型、通过 CLI/脚本集成编码 Agent，或希望零配置利用多端硬件（CUDA / Metal / ROCm / Vulkan）的场景。
- **选择 `ggml-org/llama.cpp`**：适合需要深度定制 C++ 推理内核、嵌入式集成或极端轻量级无 Go 控制面依赖的场景。
- **选择 vLLM**：适合多卡 GPU 服务器上的高并发线上服务，需要 Continuous Batching 与张量并行以最大化吞吐量。
- **选择 LM Studio**：适合偏爱纯图形界面交互、不需要无头服务器编排或自动化 CLI 工作流的桌面用户。
