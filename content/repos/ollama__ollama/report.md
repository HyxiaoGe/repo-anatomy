# ollama/ollama 项目透视与源码解读

> 用 Go 打造的本地大模型运行时与调度服务，统一托管 llama\.cpp 与 MLX 推理后端，提供开箱即用的 CLI、模型管理与兼容 API。

- **主语言**：Go
- **领域**：AI 与机器学习
- **适用场景**：希望在本地开发机或单台 GPU 服务器上零配置运行、管理并按需切换多种开源大模型的开发者与 AI 应用构建者
- **源码阅读难度**：深入
- **核心入口**：`main.go`, `cmd/cmd.go`, `server/routes.go`, `server/sched.go`, `llm/server.go`, `llm/llama_server.go`, `discover/runner.go`
- **同类竞品**：`ggml-org/llama.cpp`, `vllm-project/vllm`, `mudler/LocalAI`, `ml-explore/mlx-lm`
- **生成信息**：由 `google/gemini-4-hydrogen` 基于 commit `8a71c43` 生成于 2026-12-19

## 1. 它是干嘛的与走红背景

在本地跑开源大模型，开发者往往要面对编译 C++ 推理引擎、手动匹配 CUDA/ROCm/Vulkan 驱动、反复试错显存卸载层数，以及在多个模型间手动启停释放显存等繁琐问题。

Ollama 解决的正是“**让本地大模型像 Docker 容器一样开箱即用**”的工程痛点：它把硬件探测、模型权重管理、显存预算与多模型自动换入换出、上下文裁剪以及标准 HTTP API 封装成一个单机后台服务。它既支持通过 `llama-server` 运行海量 GGUF 量化模型与多模态模型，也在 Apple Silicon 上支持 MLX 后端，同时还兼容将特定模型请求直接代理到云端。关于社区历史增长趋势，当前仓库数据中暂无相关统计。

## 2. 核心工作原理

```mermaid
flowchart TD
    User[开发者或应用发起 API 请求] --> Router{判断模型来源}
    Router -->|云端或远程模型| Proxy[直接代理转发至远端]
    Router -->|本地模型| CacheCheck{模型是否已加载且参数兼容}
    CacheCheck -->|是| Reuse[复用常驻实例并刷新保活计时器]
    CacheCheck -->|否| Queue[进入调度队列等待加载]
    Queue --> Probe[探测可用 GPU 与剩余显存]
    Probe --> FitCheck{预估显存是否充足}
    FitCheck -->|空间不足| Evict[按策略驱逐空闲模型并等待显存回收]
    Evict --> Probe
    FitCheck -->|空间充足| Spawn[启动对应后端推理子进程]
    Spawn -->|加载 OOM| Fallback[自动缩减上下文或将视觉模块退回 CPU 重试]
    Fallback --> Reuse
    Spawn -->|就绪| Reuse
    Reuse --> Infer[执行流式推理或 Embedding 计算并返回]
```

1. **请求接入与云端/本地分流**：服务收到对话或生成请求后，先校验模型能力与参数；若模型指向云端或外部主机，直接走代理透传，否则交由本地调度器处理。
2. **智能显存预检与多模型换入换出**：如果目标模型已经在内存中且配置一致，直接复用并重置空闲倒计时；如果需要新加载模型，调度器会结合当前 GPU 剩余显存与 80% 安全阈值进行预估，空间不足时自动卸载最久未使用的模型并等待显存真正释放。
3. **子进程托管与双路径渲染**：本地 GGUF 模型通过托管的 `llama-server` 独立进程运行，Apple Silicon 上的 MLX 模型则交由 MLX 客户端运行。对于包含自定义模板或工具调用解析的模型，先在 Go 层安全分段渲染提示词再发送推理；常规模型则直接复用底层模板引擎。
4. **负载自适应与异常自愈**：系统会根据显存大小和 FlashAttention 支持情况自动调整批处理大小；一旦加载发生显存溢出（OOM），会自动尝试缩小默认上下文窗口、清理其他驻留模型或将多模态视觉模块退回 CPU 后重试。

## 3. 真本事与适用边界

### 真本事

- 具备完善的显存预算与四级 OOM 自愈能力：加载前按 80\% 显存阈值预检决定是否驱逐旧模型，加载失败时能自动阶梯缩减默认上下文长度、驱逐其他全部模型重试，或在多模态场景下将视觉编码器自动回退至 CPU 卸载。
  *源码依据：[`server/sched.go#L611-L625`](https://github.com/ollama/ollama/blob/8a71c43b48a2f3adc89651b62d0ee95060f08cea/server/sched.go#L611-L625)（`load`）；[`server/sched.go#L712-L732`](https://github.com/ollama/ollama/blob/8a71c43b48a2f3adc89651b62d0ee95060f08cea/server/sched.go#L712-L732)（`load`）；[`llm/llama_server.go#L1236-L1250`](https://github.com/ollama/ollama/blob/8a71c43b48a2f3adc89651b62d0ee95060f08cea/llm/llama_server.go#L1236-L1250)（`Load`）；[`llm/llama_server.go#L1278-L1296`](https://github.com/ollama/ollama/blob/8a71c43b48a2f3adc89651b62d0ee95060f08cea/llm/llama_server.go#L1278-L1296)（`retryWithMMProjCPUOffload`） · → 源码 Step 3 · → 亮点 2*
- 模型生命周期管理精细且并发安全：相同配置请求直接复用常驻实例并刷新保活计时器；需要换模或超限时通过引用计数安全等待在途请求结束，再等待 VRAM 真正释放后才移除记录，避免显存假释放导致的连环 OOM。
  *源码依据：[`server/sched.go#L234-L263`](https://github.com/ollama/ollama/blob/8a71c43b48a2f3adc89651b62d0ee95060f08cea/server/sched.go#L234-L263)（`getRunner`）；[`server/sched.go#L428-L474`](https://github.com/ollama/ollama/blob/8a71c43b48a2f3adc89651b62d0ee95060f08cea/server/sched.go#L428-L474)（`processCompleted`）；[`server/sched.go#L514-L534`](https://github.com/ollama/ollama/blob/8a71c43b48a2f3adc89651b62d0ee95060f08cea/server/sched.go#L514-L534)（`waitForVRAMRecovery`） · → 源码 Step 2 · → 亮点 1*
- 跨平台硬件适配极深：通过两阶段 GPU 探测剔除不兼容驱动与重复设备，针对集成显卡自动区分 Linux 直接 I\/O、Vulkan 内存映射与 Windows 共享内存配额，并用独立环境变量与 OS 作业对象隔离防止库冲突和孤儿进程。
  *源码依据：[`discover/runner.go#L84-L185`](https://github.com/ollama/ollama/blob/8a71c43b48a2f3adc89651b62d0ee95060f08cea/discover/runner.go#L84-L185)（`filterOverlapByLibrary`）；[`llm/llama_server.go#L583-L609`](https://github.com/ollama/ollama/blob/8a71c43b48a2f3adc89651b62d0ee95060f08cea/llm/llama_server.go#L583-L609)（`SetupLlamaServerCommandEnv`）；[`llm/llama_server.go#L782-L794`](https://github.com/ollama/ollama/blob/8a71c43b48a2f3adc89651b62d0ee95060f08cea/llm/llama_server.go#L782-L794)（`appendLoadModeArgs`） · → 源码 Step 4 · → 亮点 3*
- 对上层应用协议的边缘情况处理扎实：支持将提示词与用户输入分段以防特殊控制符注入，多轮对话超长时保留系统提示并按 token 预算自动裁剪旧消息，Embedding 遇到物理批处理超限会自动二次截断重试并支持维度裁剪归一化。
  *源码依据：[`llm/server.go#L207-L226`](https://github.com/ollama/ollama/blob/8a71c43b48a2f3adc89651b62d0ee95060f08cea/llm/server.go#L207-L226)（`PromptSegment`）；[`server/routes.go#L1308-L1366`](https://github.com/ollama/ollama/blob/8a71c43b48a2f3adc89651b62d0ee95060f08cea/server/routes.go#L1308-L1366)（`embedWithRetry`）；[`server/routes.go#L3653-L3710`](https://github.com/ollama/ollama/blob/8a71c43b48a2f3adc89651b62d0ee95060f08cea/server/routes.go#L3653-L3710)（`truncateNativeChatMessages`） · → 源码 Step 5*

### 局限与不适用边界

- GGUF 推理依赖外部 llama\-server 子进程并通过解析日志文本统计各设备显存占用（若上游日志格式变更会导致显存记账失准），且调度器同一时刻只能串行加载一个模型，切换模型或参数变更需重启子进程。
  *源码依据：[`llm/server.go#L105-L108`](https://github.com/ollama/ollama/blob/8a71c43b48a2f3adc89651b62d0ee95060f08cea/llm/server.go#L105-L108)（`NewLlamaServer`）；[`llm/llama_server.go#L1258-L1263`](https://github.com/ollama/ollama/blob/8a71c43b48a2f3adc89651b62d0ee95060f08cea/llm/llama_server.go#L1258-L1263)（`hasParsedVRAM`）；[`server/sched.go#L60-L76`](https://github.com/ollama/ollama/blob/8a71c43b48a2f3adc89651b62d0ee95060f08cea/server/sched.go#L60-L76)（`Scheduler`）*
- 定位为单机多卡调度，默认限制每块 GPU 最多同时驻留 3 个模型，且请求队列满时直接返回服务繁忙错误，不支持跨多台机器的分布式张量并行或集群级调度。
  *源码依据：[`server/sched.go#L116-L121`](https://github.com/ollama/ollama/blob/8a71c43b48a2f3adc89651b62d0ee95060f08cea/server/sched.go#L116-L121)（`defaultModelsPerGPU`）；[`server/sched.go#L256-L261`](https://github.com/ollama/ollama/blob/8a71c43b48a2f3adc89651b62d0ee95060f08cea/server/sched.go#L256-L261)（`ErrMaxQueue`）*
- 在超高并发、多租户隔离的线上生产服务场景中，相比专用的集群推理引擎，单机子进程模式在全局连续批处理吞吐与多机 KV Cache 共享上存在天然上限。
  *依据：经验判断*

## 4. 同类项目怎么选

在本地及自托管大模型推理生态中，不同工具在**易用性、吞吐能力与架构耦合度**上各有侧重：

| 项目 / 工具 | 核心定位 | 底层推理架构 | 适用场景与主要取舍 |
| :--- | :--- | :--- | :--- |
| **Ollama** | 本地模型运行与生命周期管理平台 | Go 调度器 + `llama-server` 子进程 / MLX | 适合个人开发、桌面端与单机轻量 API；开箱即用且多模型自动换入换出，但单机吞吐受限于子进程模型 |
| `ggml-org/llama.cpp` | 底层 C/C++ 推理引擎与基础服务 | 原生 C/C++ GGML 计算图与 `llama-server` | 适合追求极致启动轻量、需要深度定制采样器/量化内核或嵌入式集成的开发者；无多模型自动调度与包管理 |
| `vllm-project/vllm` | 高吞吐生产级大模型推理引擎 | Python + PyTorch / CUDA PagedAttention | 适合多卡集群与高并发多租户生产环境；支持连续批处理与分布式张量并行，但部署与显存占用较重 |
| `mudler/LocalAI` | 多模态自托管 AI 网关 | Go 网关 + gRPC 多后端插件 | 适合需要同时托管文本、图像生成、语音等多种模型协议的自托管场景；配置灵活但组件链条更长 |
| `ml-explore/mlx-lm` | Apple Silicon 原生推理工具库 | Python + Apple MLX 统一内存框架 | 适合 macOS（M 系列芯片）原生实验与微调；对苹果统一内存优化直接，但不跨平台支持 NVIDIA/AMD GPU |
| LM Studio | 桌面端图形化本地模型工作台 | 闭源桌面客户端 + 多推理后端 | 适合偏好可视化聊天界面、硬件参数滑块调节的终端用户；非纯命令行/服务端自动化工具链 |

**选型建议**：
- 如果你需要**一条命令拉起开源模型、在多个模型间自动切换并保持显存不炸**，且主要面向个人电脑或单台工作站，选 **Ollama**。
- 如果你需要**部署多用户高并发的线上生产集群**，优先考虑 `vllm-project/vllm`。
- 如果你只需在固定硬件上常驻**单一 GGUF 模型**并希望减少中间调度层开销，直接使用 `ggml-org/llama.cpp` 更精简。

## 5. 项目健康度

从仓库工程结构观察，Ollama 的工程化成熟度较高：
- **CI/CD 与多维测试矩阵**：`.github/workflows/` 下配置了常规单元测试（`test.yaml`）、安装脚本测试（`test-install.yaml`）、上游 `llama.cpp` 同步回归测试（`test-llamacpp-update.yaml`）、分词器测试（`test-tokenizer.yaml`）与语法约束测试（`test-xgrammar.yaml`），并配有 `.golangci.yaml` 代码规范检查。
- **兼容性与端到端保障**：核心包（`server/`、`llm/`、`discover/`、`model/`）均配有密集的单元测试，且独立维护了 `apicompattest/` 目录专门验证与 OpenAI Chat/Responses 及 Anthropic 协议的兼容性。
- **跨平台构建支撑**：包含完整的 CMake 预设（`CMakePresets.json`）、`llama/compat/` 上游补丁层以及针对 Windows/macOS/Linux 的桌面端与托盘更新组件（`app/`）。

---

> **以下为源码深度解读部分**：基于本次实际精读 **8 个仓库文件（共 3451 行内容）** 生成，所有源码定位均锁定于 commit `8a71c43`。

## 6. 源码级架构与模块映射

Ollama 整体采用“**单 Go 二进制入口 + HTTP 调度网关 + 独立推理子进程**”的分层架构，各核心模块职责如下：

1. **CLI 与 TUI 交互层（`main.go`、`cmd/cmd.go`）**：程序从 [`main.go#L11-L13`](https://github.com/ollama/ollama/blob/8a71c43b48a2f3adc89651b62d0ee95060f08cea/main.go#L11-L13) 进入 Cobra CLI 框架，由 `cmd/cmd.go` 组装交互式命令行、Bubbletea TUI 选择器（[`cmd/cmd.go#L62-L91`](https://github.com/ollama/ollama/blob/8a71c43b48a2f3adc89651b62d0ee95060f08cea/cmd/cmd.go#L62-L91)）以及模型管理指令，既可启动后台 HTTP 服务，也可作为客户端连接本地或远程服务。
2. **HTTP 路由与协议适配层（`server/routes.go`）**：基于 Gin 构建 REST API（`/api/generate`、`/api/chat`、`/api/embed` 等），负责模型引用解析、能力校验、云端 `:cloud` 或远程模型代理转发（[`server/routes.go#L343-L478`](https://github.com/ollama/ollama/blob/8a71c43b48a2f3adc89651b62d0ee95060f08cea/server/routes.go#L343-L478)）、请求参数合并（[`server/routes.go#L140-L174`](https://github.com/ollama/ollama/blob/8a71c43b48a2f3adc89651b62d0ee95060f08cea/server/routes.go#L140-L174)）以及多轮对话上下文裁剪（[`server/routes.go#L3653-L3710`](https://github.com/ollama/ollama/blob/8a71c43b48a2f3adc89651b62d0ee95060f08cea/server/routes.go#L3653-L3710)）。
3. **模型调度与显存管理层（`server/sched.go`）**：核心状态机 `Scheduler` 通过 `pendingReqCh`、`finishedReqCh` 与 `expiredCh` 协调模型生命周期（[`server/sched.go#L60-L82`](https://github.com/ollama/ollama/blob/8a71c43b48a2f3adc89651b62d0ee95060f08cea/server/sched.go#L60-L82)），结合引用计数、空闲超时计时器（`keep_alive`）与显存预检决定复用、加载或驱逐模型。
4. **推理后端抽象与子进程托管层（`llm/server.go`、`llm/llama_server.go`、`mlxrunner/`）**：通过统一的 `LlamaServer` 接口（[`llm/server.go#L59-L78`](https://github.com/ollama/ollama/blob/8a71c43b48a2f3adc89651b62d0ee95060f08cea/llm/server.go#L59-L78)）屏蔽后端差异。GGUF 模型由 `llamaServerRunner` 托管上游 `llama-server` 子进程并通过本地 HTTP 通信（[`llm/llama_server.go#L105-L119`](https://github.com/ollama/ollama/blob/8a71c43b48a2f3adc89651b62d0ee95060f08cea/llm/llama_server.go#L105-L119)）；Apple Silicon 上的 MLX 模型则由 `mlxrunner` 负责（[`server/sched.go#L649-L651`](https://github.com/ollama/ollama/blob/8a71c43b48a2f3adc89651b62d0ee95060f08cea/server/sched.go#L649-L651)）。
5. **跨平台硬件探测层（`discover/gpu.go`、`discover/runner.go`）**：在首次调度时扫描 CUDA、ROCm、Vulkan、Metal 等动态库目录，执行两阶段 GPU 初始化验证、去重与内存基线采集（[`discover/runner.go#L36-L185`](https://github.com/ollama/ollama/blob/8a71c43b48a2f3adc89651b62d0ee95060f08cea/discover/runner.go#L36-L185)）。

```mermaid
flowchart LR
    CLI[CLI 与 TUI 入口] --> Routes[HTTP 路由与请求适配层]
    Routes -->|本地模型调度| Sched[Scheduler 模型调度器]
    Routes -->|云端模型标识| Cloud[云端代理转发]
    Sched -->|查询硬件与内存| Discover[GPU 与系统内存探测]
    Sched -->|GGUF 模型| LlamaRunner[llama-server 子进程托管]
    Sched -->|MLX 模型| MLXRunner[MLX Runner 客户端]
    LlamaRunner -->|本地 HTTP 推理| Subproc[llama-server 进程]
```

## 7. 源码阅读路线

### Step 1：入口分派与 HTTP 请求接入

程序由 `main.go` 进入 CLI 框架；当请求抵达 HTTP 服务（如 `GenerateHandler`）时，先解析模型引用并分流 `:cloud` 或远程代理，随后通过 `scheduleRunner` 合并模型默认选项与请求参数，向调度器申请可用的推理实例。

**源码定位**：[`main.go#L1-L13`](https://github.com/ollama/ollama/blob/8a71c43b48a2f3adc89651b62d0ee95060f08cea/main.go#L1-L13)（`main`）；[`server/routes.go#L244-L307`](https://github.com/ollama/ollama/blob/8a71c43b48a2f3adc89651b62d0ee95060f08cea/server/routes.go#L244-L307)（`scheduleRunner`）；[`server/routes.go#L309-L350`](https://github.com/ollama/ollama/blob/8a71c43b48a2f3adc89651b62d0ee95060f08cea/server/routes.go#L309-L350)（`GenerateHandler`）

### Step 2：调度器双循环与引用计数模型

`getRunner` 先在 `loaded` 映射中尝试快速复用（无需重载时直接增加 `refCount` 并返回）；未命中或配置变化时请求进入 `pendingReqCh`，由 `processPending` 串行协调 GPU 刷新、空间驱逐与加载，而 `processCompleted` 负责在请求上下文结束后递减计数并维护 `keep_alive` 过期计时器。

**源码定位**：[`server/sched.go#L234-L263`](https://github.com/ollama/ollama/blob/8a71c43b48a2f3adc89651b62d0ee95060f08cea/server/sched.go#L234-L263)（`getRunner`）；[`server/sched.go#L286-L326`](https://github.com/ollama/ollama/blob/8a71c43b48a2f3adc89651b62d0ee95060f08cea/server/sched.go#L286-L326)（`processPending`）；[`server/sched.go#L428-L475`](https://github.com/ollama/ollama/blob/8a71c43b48a2f3adc89651b62d0ee95060f08cea/server/sched.go#L428-L475)（`processCompleted`）

### Step 3：硬件探测、显存预检与模型加载

`GPUDevices` 通过两阶段扫描与兼容性验证构建可用 GPU 列表；`load` 在创建子进程前先读取 GGUF 元数据并按 80% 可用显存阈值预检是否需要驱逐旧模型，若 `llama.Load` 发生 OOM 则按条件触发上下文阶梯降级或全量驱逐重试。

**源码定位**：[`discover/runner.go#L36-L185`](https://github.com/ollama/ollama/blob/8a71c43b48a2f3adc89651b62d0ee95060f08cea/discover/runner.go#L36-L185)（`GPUDevices`）；[`server/sched.go#L564-L635`](https://github.com/ollama/ollama/blob/8a71c43b48a2f3adc89651b62d0ee95060f08cea/server/sched.go#L564-L635)（`load`）；[`server/sched.go#L690-L736`](https://github.com/ollama/ollama/blob/8a71c43b48a2f3adc89651b62d0ee95060f08cea/server/sched.go#L690-L736)（`load`）

### Step 4：llama\-server 子进程托管与环境变量隔离

`NewLlamaServer` 统一将 GGUF 模型交由 `llama-server` 子进程运行，组装 `-ngl`、`--flash-attn`、`--load-mode` 与 GPU 动态库路径并绑定 OS Job 防止孤儿进程；`Load` 等待健康检查就绪，并在多模态 projector GPU 卸载 OOM 时自动回退到 CPU 卸载重试。

**源码定位**：[`llm/server.go#L105-L119`](https://github.com/ollama/ollama/blob/8a71c43b48a2f3adc89651b62d0ee95060f08cea/llm/server.go#L105-L119)（`NewLlamaServer`）；[`llm/llama_server.go#L551-L593`](https://github.com/ollama/ollama/blob/8a71c43b48a2f3adc89651b62d0ee95060f08cea/llm/llama_server.go#L551-L593)（`SetupLlamaServerCommandEnv`）；[`llm/llama_server.go#L1236-L1276`](https://github.com/ollama/ollama/blob/8a71c43b48a2f3adc89651b62d0ee95060f08cea/llm/llama_server.go#L1236-L1276)（`Load`）

### Step 5：对话上下文裁剪与 Embedding 重试链路

推理前，聊天链路通过 `truncateNativeChatMessages` 保留 `system` 消息并按 `NumCtx` 裁剪最旧对话轮次，同时利用 `PromptSegment` 隔离用户输入防止控制 token 注入；Embedding 链路则在遭遇 runner 返回 413 超长错误时自动按 `NumBatch` 进行二次截断重试。

**源码定位**：[`llm/server.go#L207-L226`](https://github.com/ollama/ollama/blob/8a71c43b48a2f3adc89651b62d0ee95060f08cea/llm/server.go#L207-L226)（`PromptSegment`）；[`server/routes.go#L3653-L3710`](https://github.com/ollama/ollama/blob/8a71c43b48a2f3adc89651b62d0ee95060f08cea/server/routes.go#L3653-L3710)（`truncateNativeChatMessages`）；[`server/routes.go#L1308-L1366`](https://github.com/ollama/ollama/blob/8a71c43b48a2f3adc89651b62d0ee95060f08cea/server/routes.go#L1308-L1366)（`embedWithRetry`）

## 8. 3 个值得借鉴的工程亮点

### 亮点 1：双锁隔离与无阻塞异步卸载机制

调度器严格区分保护全局映射表的 `loadedMu` 与保护单个实例状态的 `refMu`。在模型加载完成或到期卸载时，代码会在释放 `loadedMu` 之后才执行 `runner.unload()`（终止子进程）并阻塞等待 `waitForVRAMRecovery` 完成；同样在清理重复加载的旧 runner 时也遵循“绝不在持有 `loadedMu` 时等待 `refMu` 或 `Close()`”的锁序约束，从而避免慢速卸载操作卡死其他已加载模型的并发请求。

**源码定位**：[`server/sched.go#L490-L535`](https://github.com/ollama/ollama/blob/8a71c43b48a2f3adc89651b62d0ee95060f08cea/server/sched.go#L490-L535)（`waitForVRAMRecovery`）；[`server/sched.go#L787-L805`](https://github.com/ollama/ollama/blob/8a71c43b48a2f3adc89651b62d0ee95060f08cea/server/sched.go#L787-L805)（`load`）

### 亮点 2：基于日志流解析的显存闭环与四级 OOM 自愈

由于 `llama-server` 作为独立子进程自行分配显存，Ollama 在其标准输出/错误流上挂载了 `memoryParsingWriter` 实时解析各设备的实际显存与系统剩余显存。当模型加载遭遇 OOM 时，系统构建了递进式自愈防线：多模态场景优先尝试将视觉 projector 回退至 CPU 卸载重试；若为自动选择的上下文长度，则按 `>32768 → 32768 → 4096` 阶梯缩减 `num_ctx` 并重新计算批处理大小；若仍有其他模型驻留则驱逐全部已加载模型后重试一次。

**源码定位**：[`llm/llama_server.go#L1101-L1103`](https://github.com/ollama/ollama/blob/8a71c43b48a2f3adc89651b62d0ee95060f08cea/llm/llama_server.go#L1101-L1103)（`memoryParsingWriter`）；[`llm/llama_server.go#L1236-L1250`](https://github.com/ollama/ollama/blob/8a71c43b48a2f3adc89651b62d0ee95060f08cea/llm/llama_server.go#L1236-L1250)（`Load`）；[`server/sched.go#L712-L732`](https://github.com/ollama/ollama/blob/8a71c43b48a2f3adc89651b62d0ee95060f08cea/server/sched.go#L712-L732)（`load`）；[`server/sched.go#L832-L858`](https://github.com/ollama/ollama/blob/8a71c43b48a2f3adc89651b62d0ee95060f08cea/server/sched.go#L832-L858)（`reduceAutoNumCtxForLoadOOM`）

### 亮点 3：面向异构集成显卡（iGPU）的平台级内存模式自适应

针对集成显卡（iGPU）与 CPU 共享物理内存的硬件特性，Ollama 做了细致的平台级区分：调度器在计算可用内存时同步考量设备基线与系统实时空闲内存防止超卖；启动 `llama-server` 时，对 Linux CUDA/ROCm iGPU 启用 `--load-mode dio` 绕过操作系统页缓存，对 Vulkan 启用 `mmap`，并在 Windows WDDM 下避开将权重放入会与设备显存争抢同一半共享内存配额的 pinned host buffer，防止部分卸载时因预算溢出导致 KV Cache 分配失败。

**源码定位**：[`llm/llama_server.go#L782-L800`](https://github.com/ollama/ollama/blob/8a71c43b48a2f3adc89651b62d0ee95060f08cea/llm/llama_server.go#L782-L800)（`appendLoadModeArgs`）；[`server/sched.go#L985-L1000`](https://github.com/ollama/ollama/blob/8a71c43b48a2f3adc89651b62d0ee95060f08cea/server/sched.go#L985-L1000)（`availableMemoryForLoad`）
