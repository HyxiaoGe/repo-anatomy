# fatedier/frp 项目透视与源码解读

> 用 Go 编写的高性能反向代理与内网穿透工具，支持 TCP\/UDP\/HTTP\/HTTPS 暴露及 P2P 直连。

- **主语言**：Go
- **领域**：网络与协议
- **适用场景**：需要将 NAT 或防火墙后的内网服务（如 SSH、Web 应用、数据库或游戏服务器）安全暴露到公网的开发者与运维团队
- **源码阅读难度**：进阶
- **核心入口**：`cmd/frps/main.go`, `cmd/frpc/main.go`, `server/service.go`, `client/service.go`, `server/control.go`, `client/control.go`
- **同类竞品**：`ehang-io/nps`, `rapiz1/rathole`, `cloudflare/cloudflared`
- **生成信息**：由 `google/gemini-4-hydrogen` 基于 commit `c05d14a` 生成于 2026-12-18

## 1. 它是干嘛的与走红背景

在家庭宽带、企业内网或受限防火墙环境中部署服务时，主机通常没有独立的公网 IP，外部用户无法直接访问。`frp` 通过“公网中转服务端（`frps`）+ 内网客户端（`frpc`）”的反向代理模型解决这一痛点：由内网客户端主动向公网服务端建立长连接隧道，再由服务端将公网流量安全转发回内网目标端口。

除了基础的 TCP/UDP 端口转发，`frp` 还内置了基于域名和 URL 的 HTTP/HTTPS 虚拟主机路由、多路复用（默认 yamux）、QUIC/KCP/WebSocket 传输支持、STCP/SUDP 私有加密访问、XTCP P2P 点对点打洞以及服务端/客户端 Web 管理面板。凭借简单的 TOML 配置和单二进制部署体验，该项目在 GitHub 上已获得超过 111k Stars 与 15k Forks，成为 Go 生态中最广泛使用的内网穿透工具之一。

### 上手体感

在客户端配置文件 `conf/frpc.toml` 中指定服务端地址，并将内网 22 端口映射到服务端公网 6000 端口：

```toml
serverAddr = "127.0.0.1"
serverPort = 7000

[[proxies]]
name = "test-tcp"
type = "tcp"
localIP = "127.0.0.1"
localPort = 22
remotePort = 6000
```

*原样摘自：[`conf/frpc.toml#L1-L9`](https://github.com/fatedier/frp/blob/c05d14aa566b2e40727842a13433b8d965cd33f0/conf/frpc.toml#L1-L9)（`test-tcp`）*

## 2. 核心工作原理

```mermaid
sequenceDiagram
  autonumber
  participant User as 公网用户
  participant Server as frps 服务端
  participant Client as frpc 客户端
  participant Local as 内网本地服务

  Client->>Server: 1. 建立控制连接并鉴权登录 (TCP/QUIC/KCP/WS)
  Client->>Server: 2. 注册代理规则 (监听端口 / 域名路由)
  Server-->>Client: 3. 确认代理就绪 (可选预拉起空闲工作连接池)
  User->>Server: 4. 发起公网访问请求
  alt 空闲连接池有可用连接
    Server->>Server: 从连接池直接取出工作连接
  else 连接池为空或未开启预连接
    Server->>Client: 通过控制通道下发“拉起工作连接”指令
    Client->>Server: 新建工作连接或开启 yamux 流连回服务端
  end
  Server->>Client: 5. 下发启动指令并绑定用户连接与工作连接
  Client->>Local: 6. 拨号连接本地目标端口
  User<<-->>Local: 7. 双向字节流转发 (可选加密/压缩/限速)
```

1. **反向控制通道与代理注册**：由于内网客户端没有公网 IP，必须由客户端主动向服务端发起连接并完成鉴权登录，建立一条长期保活的控制通道。随后客户端将配置好的代理规则发送给服务端，由服务端在公网上开启对应端口监听或注册 HTTP/HTTPS 虚拟主机路由。
2. **工作连接池与按需拉起**：默认情况下客户端会在单个 TCP 连接上开启 yamux 多路复用（也可配置关闭，或改用 QUIC、KCP、WebSocket 传输）。若配置了连接池数量（`poolCount > 0`），客户端会提前建立若干空闲工作连接在服务端待命；当公网用户请求到达时，服务端优先取用空闲连接，若池空则通过控制通道通知客户端即时补充一条新连接（或复用流）。
3. **双向流量桥接与可选处理**：拿到工作连接后，服务端通知客户端该连接对应的代理名称与源/目标地址，客户端随即便向内网本地服务端口发起连接（或交由客户端插件处理）。两端就绪后，双方直接对连接进行双向拷贝转发，并按代理配置决定是否叠加端到端加密、压缩、带宽限速或 Proxy Protocol 头。

## 3. 真本事与适用边界

### 真本事

- 单端口多协议复用与可插拔传输抽象：服务端在同一主端口上通过首字节特征分流普通连接、WebSocket、frp TLS，并在端口配置一致时复用 HTTP\/HTTPS 虚拟主机流量；客户端通过 Connector 接口屏蔽了 TCP（默认可启用 yamux 多路复用）、QUIC 与 WebSocket 的建连细节。
  *源码依据：[`server/service.go#L234-L249`](https://github.com/fatedier/frp/blob/c05d14aa566b2e40727842a13433b8d965cd33f0/server/service.go#L234-L249)（`muxer`）；[`server/service.go#L286-L292`](https://github.com/fatedier/frp/blob/c05d14aa566b2e40727842a13433b8d965cd33f0/server/service.go#L286-L292)（`websocketLn`）；[`server/service.go#L311-L318`](https://github.com/fatedier/frp/blob/c05d14aa566b2e40727842a13433b8d965cd33f0/server/service.go#L311-L318)（`ListenHTTP`）；[`server/service.go#L351-L355`](https://github.com/fatedier/frp/blob/c05d14aa566b2e40727842a13433b8d965cd33f0/server/service.go#L351-L355)（`tlsListener`）；[`client/connector.go#L79-L135`](https://github.com/fatedier/frp/blob/c05d14aa566b2e40727842a13433b8d965cd33f0/client/connector.go#L79-L135)（`NewConnector`） · → 源码 Step 1*
- 兼顾延迟与突发流量的工作连接池：服务端为每个客户端维护有界空闲连接池，命中后异步补齐，池空时即时请求新连接；针对客户端拨号失败无回包的场景，在空闲窗口期触发一次性定时校验补齐缺口，避免无效高频重试。
  *源码依据：[`server/control.go#L609-L661`](https://github.com/fatedier/frp/blob/c05d14aa566b2e40727842a13433b8d965cd33f0/server/control.go#L609-L661)（`GetWorkConn`）；[`server/control.go#L666-L714`](https://github.com/fatedier/frp/blob/c05d14aa566b2e40727842a13433b8d965cd33f0/server/control.go#L666-L714)（`finishWorkConnRequest`） · → 亮点 2*
- 严谨的同客户端代际替换机制：当同一客户端重连时，服务端通过严格锁序与前驱退出屏障确保旧会话彻底清理资源后才激活新会话，防止新旧控制连接互相踩踏或残留无效代理状态。
  *源码依据：[`server/control.go#L79-L106`](https://github.com/fatedier/frp/blob/c05d14aa566b2e40727842a13433b8d965cd33f0/server/control.go#L79-L106)（`lockCurrentRun`）；[`server/control.go#L110-L172`](https://github.com/fatedier/frp/blob/c05d14aa566b2e40727842a13433b8d965cd33f0/server/control.go#L110-L172)（`Add`）；[`server/control.go#L552-L583`](https://github.com/fatedier/frp/blob/c05d14aa566b2e40727842a13433b8d965cd33f0/server/control.go#L552-L583)（`Replaced`） · → 亮点 1*

### 局限与不适用边界

- 常规 TCP\/HTTP\/UDP 代理模式下，所有公网与内网之间的双向流量都必须经过服务端中转，并由服务端承担加解密、压缩与限速开销，大带宽场景下服务端公网出口与 CPU 容易成为瓶颈（虽提供 XTCP P2P 模式，但依赖双方 NAT 类型配合）。
  *源码依据：[`server/proxy/proxy.go#L268-L325`](https://github.com/fatedier/frp/blob/c05d14aa566b2e40727842a13433b8d965cd33f0/server/proxy/proxy.go#L268-L325)（`handleUserTCPConnection`）*
- 服务端端口分配器依赖单进程内的互斥锁与内存映射表追踪已用和保留端口，并通过本地 `net.Listen` 试探可用性，因此原生面向单机部署，不支持多台服务端实例直接共享动态端口分配状态。
  *源码依据：[`server/ports/ports.go#L36-L45`](https://github.com/fatedier/frp/blob/c05d14aa566b2e40727842a13433b8d965cd33f0/server/ports/ports.go#L36-L45)（`Manager`）；[`server/ports/ports.go#L82-L147`](https://github.com/fatedier/frp/blob/c05d14aa566b2e40727842a13433b8d965cd33f0/server/ports/ports.go#L82-L147)（`Acquire`）*
- 在跨国或高丢包弱网环境下，若沿用默认的单一 TCP 多路复用（`yamux`）承载大量并发流，底层共享的单个 TCP 拥塞窗口可能引发队头阻塞，此时需在配置中切换为 QUIC\/KCP 传输或关闭多路复用。
  *依据：经验判断*

## 4. 同类项目怎么选

在开源内网穿透与隧道代理生态中，不同项目的架构取舍差异明显：

| 项目 | 架构定位与协议模型 | 适用场景取舍 |
| :--- | :--- | :--- |
| **`fatedier/frp`** | 经典自托管 C/S 架构；支持 TCP/UDP/HTTP/HTTPS、yamux/QUIC/KCP/WS 多传输层、STCP/SUDP 私有访问及 XTCP P2P 穿透 | 适合拥有独立公网 VPS、需要灵活自托管与丰富协议/路由/鉴权能力的个人与团队 |
| **`ehang-io/nps`** | Go 编写的轻量级自托管内网穿透代理，内置 Web 管理后台与多协议转发能力 | 适合偏好开箱即用 Web 控制台集中管理客户端与隧道规则的自托管场景 |
| **`rapiz1/rathole`** | 基于 Rust 的高性能轻量级反向代理，主打低内存占用与高吞吐，配置与功能模型相对精简 | 适合资源受限的嵌入式/边缘设备，或仅需纯 TCP/UDP 高效转发、不需要复杂 HTTP 路由与插件的场景 |
| **`cloudflare/cloudflared`** | 依托 Cloudflare 全球边缘网络的零信任隧道客户端，无需自备公网服务器 IP 与端口映射 | 适合将内网 Web/SSH 服务直接接入 Cloudflare CDN 与 Zero Trust 权限体系，但强依赖外部云服务 |
| **ngrok** | 商业化托管边缘隧道服务（早期开源版本已停止演进），提供即开即用的公网域名与流量检查面板 | 适合临时本地开发联调、Webhook 调试等无需自建基础设施的快速开发场景 |

**选型建议**：
- 如果你手头有公网服务器，希望完全掌控数据链路并覆盖 SSH、HTTP 虚拟主机、P2P 直连等多样需求，优先选 **`fatedier/frp`**。
- 如果机器内存极度紧张且只转发基础 TCP/UDP 流量，可评估 **`rapiz1/rathole`**。
- 如果不想维护公网中转服务器且服务面向公网 Web 访问，可直接使用 **`cloudflare/cloudflared`** 或 **ngrok**。

## 5. 项目健康度

从仓库结构与工程配置来看，`fatedier/frp` 具有很高的维护成熟度：
- **自动化测试覆盖扎实**：针对高并发与边界状态配备了专项单元测试，例如 `server/control_session_test.go`、`server/prelogin_gate_test.go`、`client/service_lifecycle_test.go`、`client/service_reload_test.go` 以及 `pkg/msg/handler_yamux_test.go`，并配有 `hack/run-e2e.sh` 和 `hack/run-e2e-compatibility.sh` 端到端兼容性测试脚本。
- **构建与发布流水线完善**：使用 Go 1.26（`go.mod`），集成 `.github/workflows/golangci-lint.yml` 静态检查、`.github/workflows/goreleaser.yml` 与 `Makefile.cross-compiles` 跨平台构建，以及 `dockerfiles/` 容器镜像构建脚本。
- **前端与可观测性配套**：仓库内包含约 16% 的 TypeScript/Vue 代码用于服务端与客户端 Dashboard，且服务端支持 Prometheus 指标暴露与独立 `metricsServer` 端口隔离。

---

> **以下为源码深度解读部分**：基于本次实际精读 **9 个仓库文件（共 3358 行内容）** 生成，所有源码定位均锁定于 commit `c05d14a`。

## 6. 源码级架构与模块映射

`frp` 采用**控制面与数据面分离、客户端主动反向建连**的 C/S 架构，核心代码按端拆分在 `server/`、`client/` 与共享协议/工具库 `pkg/` 下：

```mermaid
flowchart LR
  subgraph Client["客户端 (client)"]
    CSvc["Service (生命周期/重连)"] --> CConn["Connector (TCP/yamux/QUIC/WS)"]
    CSvc --> CCtl["Control (消息分发/心跳)"]
    CCtl --> CPM["proxy.Manager & BaseProxy"]
    CPM --> LocalSvc["本地目标服务"]
  end

  subgraph Server["服务端 (server)"]
    SSvc["Service & Muxer (单端口多协议接入)"] --> SCtlMgr["ControlManager & Control"]
    SCtlMgr --> SPxy["proxy.BaseProxy (公网监听与转发)"]
    SPxy --> SPorts["ports.Manager (端口分配与保留)"]
    SPxy --> PubUser["公网用户"]
  end

  CConn -- "控制流 & 工作连接" --> SSvc
  CCtl <-- "Ping/Pong, NewProxy, ReqWorkConn" --> SCtlMgr
```

### 核心模块与职责映射
1. **服务端接入与多协议复用（`server/service.go`）**：[`server/service.go#L151-L401`](https://github.com/fatedier/frp/blob/c05d14aa566b2e40727842a13433b8d965cd33f0/server/service.go#L151-L401) 中的 `NewService` 统一初始化底层监听器与资源控制器，利用 `muxer` 在同一主端口上按首字节特征分流普通连接、WebSocket、frp TLS 以及（在配置端口一致时复用的）HTTP/HTTPS 虚拟主机请求；[`server/service.go#L536-L649`](https://github.com/fatedier/frp/blob/c05d14aa566b2e40727842a13433b8d965cd33f0/server/service.go#L536-L649) 中的 `handleConnection` 读取首条消息，将连接分发至控制面注册（`msg.Login`）、工作连接入池（`msg.NewWorkConn`）或访客连接（`msg.NewVisitorConn`）。
2. **服务端会话控制与工作连接池（`server/control.go`）**：`ControlManager`（[`server/control.go#L63-L172`](https://github.com/fatedier/frp/blob/c05d14aa566b2e40727842a13433b8d965cd33f0/server/control.go#L63-L172)）负责按 `runID` 追踪在线客户端并处理同客户端重连时的代际替换；单个 `Control` 实例（[`server/control.go#L392-L443`](https://github.com/fatedier/frp/blob/c05d14aa566b2e40727842a13433b8d965cd33f0/server/control.go#L392-L443)）通过 `msgDispatcher` 处理 `NewProxy`、`Ping`、`CloseProxy` 等控制消息，并维护有界通道 `workConnCh` 作为工作连接池（[`server/control.go#L609-L661`](https://github.com/fatedier/frp/blob/c05d14aa566b2e40727842a13433b8d965cd33f0/server/control.go#L609-L661)）。
3. **服务端代理转发与端口分配（`server/proxy/proxy.go`、`server/ports/ports.go`）**：`RegisterProxy`（[`server/control.go#L904-L981`](https://github.com/fatedier/frp/blob/c05d14aa566b2e40727842a13433b8d965cd33f0/server/control.go#L904-L981)）根据配置创建对应类型的代理并启动监听；公网请求到达时，[`server/proxy/proxy.go#L268-L325`](https://github.com/fatedier/frp/blob/c05d14aa566b2e40727842a13433b8d965cd33f0/server/proxy/proxy.go#L268-L325) 中的 `handleUserTCPConnection` 从连接池获取 `WorkConn`，按需叠加加密、压缩和限速包装后通过 `libio.Join` 双向桥接。端口型代理则通过 [`server/ports/ports.go#L82-L147`](https://github.com/fatedier/frp/blob/c05d14aa566b2e40727842a13433b8d965cd33f0/server/ports/ports.go#L82-L147) 中的 `Manager.Acquire` 统一分配、校验并追踪 24 小时保留端口。
4. **客户端重连、传输抽象与本地回连（`client/service.go`、`client/connector.go`、`client/control.go`、`client/proxy/proxy.go`）**：`Service.Run`（[`client/service.go#L247-L321`](https://github.com/fatedier/frp/blob/c05d14aa566b2e40727842a13433b8d965cd33f0/client/service.go#L247-L321)）通过指数退避循环登录服务端并由 `keepControllerWorking` 维持断线重连；`NewConnector`（[`client/connector.go#L79-L135`](https://github.com/fatedier/frp/blob/c05d14aa566b2e40727842a13433b8d965cd33f0/client/connector.go#L79-L135)）屏蔽了 TCP（默认可开启 yamux 多路复用）、QUIC 与 WebSocket 的建连差异；客户端 `Control`（[`client/control.go#L124-L162`](https://github.com/fatedier/frp/blob/c05d14aa566b2e40727842a13433b8d965cd33f0/client/control.go#L124-L162)）收到 `ReqWorkConn` 后异步发起工作连接并转交 [`client/proxy/proxy.go#L173-L250`](https://github.com/fatedier/frp/blob/c05d14aa566b2e40727842a13433b8d965cd33f0/client/proxy/proxy.go#L173-L250) 中的 `HandleTCPWorkConnection` 拨号本地服务端口完成桥接。

## 7. 源码阅读路线

### Step 1：服务端启动与单端口多协议复用初始化

在 `NewService` 中，服务端监听主 TCP 端口并用 `mux.NewMux` 包装，从而在同一端口上按首字节前缀分流普通连接、WebSocket、frp TLS 以及（在 `BindPort` 与 `VhostHTTPPort`/`VhostHTTPSPort` 相同时启用的）HTTP/HTTPS 虚拟主机流量；同时按配置可选启动 KCP、QUIC 与 SSH 隧道网关。

**源码定位**：[`server/service.go#L234-L249`](https://github.com/fatedier/frp/blob/c05d14aa566b2e40727842a13433b8d965cd33f0/server/service.go#L234-L249)（`muxer`）；[`server/service.go#L286-L292`](https://github.com/fatedier/frp/blob/c05d14aa566b2e40727842a13433b8d965cd33f0/server/service.go#L286-L292)（`websocketLn`）；[`server/service.go#L311-L318`](https://github.com/fatedier/frp/blob/c05d14aa566b2e40727842a13433b8d965cd33f0/server/service.go#L311-L318)（`ListenHTTP`）；[`server/service.go#L351-L355`](https://github.com/fatedier/frp/blob/c05d14aa566b2e40727842a13433b8d965cd33f0/server/service.go#L351-L355)（`tlsListener`）

### Step 2：客户端登录重连与传输连接器抽象

客户端 `Service.Run` 通过 `loopLoginUntilSuccess` 发起带指数退避的登录重连循环，并由 `keepControllerWorking` 监听控制会话退出以自动重连；底层建连委托给 `NewConnector`，在 TCP 模式下默认支持开启 `yamux` 多路复用会话（`defaultConnectorImpl.Open`），在配置为 `quic` 时则切换为 `quicConnector`。

**源码定位**：[`client/service.go#L365-L428`](https://github.com/fatedier/frp/blob/c05d14aa566b2e40727842a13433b8d965cd33f0/client/service.go#L365-L428)（`loopLoginUntilSuccess`）；[`client/connector.go#L79-L135`](https://github.com/fatedier/frp/blob/c05d14aa566b2e40727842a13433b8d965cd33f0/client/connector.go#L79-L135)（`NewConnector`）

### Step 3：服务端控制会话注册与代际交接

服务端 `handleConnection` 解析新连接的首条消息，若为 `msg.Login` 则调用 `RegisterControl` 创建 `Control` 并通过 `ControlManager.Add` 接入生命周期管理，若存在同 `runID` 的旧会话则触发代际替换；最后经 `completeControlLogin` 在持锁状态下安全写回 `LoginResp` 并启动服务端 `Control.worker` 心跳与消息循环。

**源码定位**：[`server/service.go#L536-L610`](https://github.com/fatedier/frp/blob/c05d14aa566b2e40727842a13433b8d965cd33f0/server/service.go#L536-L610)（`handleConnection`）；[`server/control.go#L227-L249`](https://github.com/fatedier/frp/blob/c05d14aa566b2e40727842a13433b8d965cd33f0/server/control.go#L227-L249)（`completeLogin`）

### Step 4：代理注册与端口资源分配

客户端 `Control.Run` 将代理配置发送至服务端后，服务端 `handleNewProxy` 调用 `RegisterProxy` 实例化对应类型的 `Proxy` 并校验客户端最大端口数限制。对于需要分配公网端口的代理，底层会调用 `ports.Manager.Acquire` 完成端口允许范围检查、系统可用性探测以及 24 小时保留端口的优先复用。

**源码定位**：[`server/control.go#L904-L981`](https://github.com/fatedier/frp/blob/c05d14aa566b2e40727842a13433b8d965cd33f0/server/control.go#L904-L981)（`RegisterProxy`）；[`server/ports/ports.go#L82-L147`](https://github.com/fatedier/frp/blob/c05d14aa566b2e40727842a13433b8d965cd33f0/server/ports/ports.go#L82-L147)（`Acquire`）

### Step 5：公网请求接入、工作连接调度与双向转发

公网用户连接到达时，`BaseProxy.handleUserTCPConnection` 先执行服务端插件钩子，再经 `GetWorkConnFromPool` 向 `Control.GetWorkConn` 申请工作连接（池空时下发 `ReqWorkConn` 触发客户端 `handleReqWorkConn` 异步回连）。拿到连接后双方通过 `StartWorkConn` 对齐目标代理与源地址，服务端使用 `libio.Join` 桥接用户连接与工作连接，客户端则由 `HandleTCPWorkConnection` 拨号本地服务端口并按需写入 Proxy Protocol 头完成全链路打通。

**源码定位**：[`server/proxy/proxy.go#L268-L325`](https://github.com/fatedier/frp/blob/c05d14aa566b2e40727842a13433b8d965cd33f0/server/proxy/proxy.go#L268-L325)（`handleUserTCPConnection`）；[`server/control.go#L609-L661`](https://github.com/fatedier/frp/blob/c05d14aa566b2e40727842a13433b8d965cd33f0/server/control.go#L609-L661)（`GetWorkConn`）；[`client/control.go#L124-L162`](https://github.com/fatedier/frp/blob/c05d14aa566b2e40727842a13433b8d965cd33f0/client/control.go#L124-L162)（`handleReqWorkConn`）；[`client/proxy/proxy.go#L173-L250`](https://github.com/fatedier/frp/blob/c05d14aa566b2e40727842a13433b8d965cd33f0/client/proxy/proxy.go#L173-L250)（`HandleTCPWorkConnection`）

## 8. 3 个值得借鉴的工程亮点

### 亮点 1：严格锁序与递进式清理屏障的并发会话代际替换

当客户端因网络抖动重连且携带相同 `runID` 时，服务端必须保证新旧两代 `Control` 不发生状态覆盖、端口冲突或并发写错乱。`ControlManager` 为每个 `runID` 分配了一把跨代继承的 `runMu`（[`server/control.go#L52-L61`](https://github.com/fatedier/frp/blob/c05d14aa566b2e40727842a13433b8d965cd33f0/server/control.go#L52-L61)），并严格规定全局锁序为 `runMu -> cm.mu -> ctl.lifecycleMu -> registry locks`（[`server/control.go#L79-L106`](https://github.com/fatedier/frp/blob/c05d14aa566b2e40727842a13433b8d965cd33f0/server/control.go#L79-L106)），且绝不在持有 `cm.mu` 时等待 `runMu`。`Add` 注册新代 `Control` 时先调用旧代的 `markReplaced()` 获取前驱退出屏障 `handoffBarrier` 并中断旧连接读取（[`server/control.go#L154-L169`](https://github.com/fatedier/frp/blob/c05d14aa566b2e40727842a13433b8d965cd33f0/server/control.go#L154-L169)），随后通过 `WaitForHandoff()` 等待旧代 `worker` 彻底清理代理与连接后再激活新代，实现了零竞态的优雅交接。

**源码定位**：[`server/control.go#L79-L106`](https://github.com/fatedier/frp/blob/c05d14aa566b2e40727842a13433b8d965cd33f0/server/control.go#L79-L106)（`lockCurrentRun`）；[`server/control.go#L110-L172`](https://github.com/fatedier/frp/blob/c05d14aa566b2e40727842a13433b8d965cd33f0/server/control.go#L110-L172)（`Add`）；[`server/control.go#L552-L583`](https://github.com/fatedier/frp/blob/c05d14aa566b2e40727842a13433b8d965cd33f0/server/control.go#L552-L583)（`Replaced`）

### 亮点 2：工作连接池的异步补齐与空闲兜底修复机制

为了在降低首包建连延迟的同时防止连接池在异常情况下无限膨胀或永久枯竭，`Control` 将连接池容量设为 `poolCount + workConnPoolCapacityOffset`（[`server/control.go#L50`](https://github.com/fatedier/frp/blob/c05d14aa566b2e40727842a13433b8d965cd33f0/server/control.go#L50)、[`server/control.go#L466`](https://github.com/fatedier/frp/blob/c05d14aa566b2e40727842a13433b8d965cd33f0/server/control.go#L466)），多出的余量用于容纳迟到的补充连接。在 `GetWorkConn` 中（[`server/control.go#L626-L658`](https://github.com/fatedier/frp/blob/c05d14aa566b2e40727842a13433b8d965cd33f0/server/control.go#L626-L658)），命中缓存池后仅当余量低于 `poolCount` 时才请求补齐；若池空未命中，则发送一次 `ReqWorkConn` 并等待 `UserConnTimeout`，避免成功未命中时重复请求产生多余连接。此外，由于客户端拨号失败时不会回包，`finishWorkConnRequest` 会在所有在途请求归零后启动一次性延迟定时器 `checkWorkConnPool`（[`server/control.go#L687-L714`](https://github.com/fatedier/frp/blob/c05d14aa566b2e40727842a13433b8d965cd33f0/server/control.go#L687-L714)），在空闲期统一按现有通道余量补齐缺口。

**源码定位**：[`server/control.go#L609-L661`](https://github.com/fatedier/frp/blob/c05d14aa566b2e40727842a13433b8d965cd33f0/server/control.go#L609-L661)（`GetWorkConn`）；[`server/control.go#L666-L714`](https://github.com/fatedier/frp/blob/c05d14aa566b2e40727842a13433b8d965cd33f0/server/control.go#L666-L714)（`finishWorkConnRequest`）

### 亮点 3：带 24 小时保留语义的防竞态端口分配器

`server/ports/ports.go` 中的端口管理器在单把互斥锁保护下维护了 `freePorts`、`usedPorts` 和按代理名索引的 `reservedPorts` 三张状态表。当代理未指定固定端口（`port == 0`）重连时，`Acquire` 会优先检查 `reservedPorts[name]` 并在确认该端口仍处于 `freePorts` 且通过系统级 `net.Listen` 探测可用后优先复用（[`server/ports/ports.go#L100-L109`](https://github.com/fatedier/frp/blob/c05d14aa566b2e40727842a13433b8d965cd33f0/server/ports/ports.go#L100-L109)），从而避免同一代理名和其它并发代理因重用保留端口而发生竞争。已关闭的代理端口会在 `Release` 中放回 `freePorts` 并更新时间戳，由后台周期运行的 `cleanReservedPortsOnce` 清理超过 24 小时未再使用的保留记录（[`server/ports/ports.go#L208-L217`](https://github.com/fatedier/frp/blob/c05d14aa566b2e40727842a13433b8d965cd33f0/server/ports/ports.go#L208-L217)）。

**源码定位**：[`server/ports/ports.go#L82-L147`](https://github.com/fatedier/frp/blob/c05d14aa566b2e40727842a13433b8d965cd33f0/server/ports/ports.go#L82-L147)（`Acquire`）；[`server/ports/ports.go#L150-L154`](https://github.com/fatedier/frp/blob/c05d14aa566b2e40727842a13433b8d965cd33f0/server/ports/ports.go#L150-L154)（`markPortAcquiredLocked`）；[`server/ports/ports.go#L208-L217`](https://github.com/fatedier/frp/blob/c05d14aa566b2e40727842a13433b8d965cd33f0/server/ports/ports.go#L208-L217)（`cleanReservedPortsOnce`）
