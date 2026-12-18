# louislam/uptime-kuma 源码导读

> 基于 Node\.js、Socket\.IO 与 Vue 的自托管全能服务监控与状态页平台

- **主语言**：JavaScript
- **领域**：自托管应用 / 监控与可观测性
- **阅读难度**：进阶
- **核心入口**：`server/server.js`, `server/uptime-kuma-server.ts`, `server/model/monitor.js`, `server/database.js`, `src/main.js`
- **同类竞品**：`TwiN/gatus`, `upptime/upptime`, `statping-ng/statping-ng`, `netdata/netdata`
- **生成信息**：由 `google/gemini-4-hydrogen` 基于 commit `40e3957` 生成于 2026-12-18

## 1. 一句话定位与走红背景

Uptime Kuma 是一个基于 Node.js、Express、Socket.IO 与 Vue 3 构建的自托管（Self-hosted）服务可用性监控与状态页平台，支持 HTTP(s)、TCP、Ping、DNS、数据库、Docker、真实浏览器等数十种监控类型及 90+ 通知渠道。

根据 GitHub 元数据，该项目创建于 2021-07-03，已积累 95,680 Stars 与 8,978 Forks，凭借简洁的 Docker Compose 一键部署体验、响应式单页仪表盘与活跃的社区生态成为自托管监控领域的代表性项目。当前仓库主干处于 `3.0.0-beta.4` 演进阶段（与 `2.5.x` 稳定版并行），引入了 Better Auth 认证体系、MCP（Model Context Protocol）服务端支持，并正在推进核心代码向 TypeScript 的渐进式迁移。

## 2. 核心架构图

Uptime Kuma 采用典型的**前后端同构单实例服务架构**：服务端由 Express 提供 HTTP/REST/静态资源与状态页路由，由 Socket.IO 承担管理后台的实时双向状态同步，并在同一进程内维护全量监控器的异步调度循环与数据持久化。

### 核心分层

1. **引导与入口层（`server/server.js`）**：负责 Node.js 版本校验、环境变量加载、数据目录初始化、`SetupDatabase` 首次安装数据库向导，以及在数据库就绪后初始化 `better-auth` 认证系统、Prometheus 指标与各类 HTTP/Socket 路由（含新增的 `mcpRouter` MCP 协议端点）。
2. **核心容器层（`server/uptime-kuma-server.ts`）**：通过 `UptimeKumaServer` 单例集中持有 `app`、`httpServer`、`io` 实例，维护内存态 `monitorList` 与 `maintenanceList`，并在启动阶段注册 27 种 `MonitorType` 策略实现（如 `RealBrowserMonitorType`、`PingMonitorType`、`DnsMonitorType`、`TCPMonitorType` 等）。
3. **监控调度与模型层（`server/model/monitor.js`）**：`Monitor` 继承自 `BeanModel`，每个激活的监控器通过 `start(io)` 内部的 `scheduleHeartbeat` 驱动独立的 `beat()` 异步探测周期，完成维护期检查、HTTP/代理/认证/TLS 采集、状态判定、心跳入库与 Socket 广播。
4. **数据访问层（`server/database.js`）**：结合 `knex`（Schema 迁移）与 `redbean-node`（活跃记录 ORM）屏蔽底层差异，支持内置 SQLite（`better-sqlite3`）、嵌入式 MariaDB 与外部 MariaDB。

### 架构与数据流图

```mermaid
flowchart TD
    Client["浏览器 / 状态页 / MCP 客户端"] -->|HTTP / WebSocket| Express["Express + Socket.IO (server/server.js)"]
    Express --> Auth["Better Auth / API Key 鉴权"]
    Express --> Routers["API / StatusPage / MCP / Prometheus 路由"]
    Express --> ServerCore["UptimeKumaServer 单例 (monitorList)"]
    ServerCore --> Scheduler["Monitor.start 心跳调度循环"]
    Scheduler --> HttpProbe["内置 HTTP/Keyword/JsonQuery 探测"]
    Scheduler --> MonitorTypes["MonitorType 插件 (Ping/DNS/DB/Browser 等)"]
    Scheduler --> Notifier["Notification 通知分发"]
    ServerCore --> DB["Database (Knex + RedBeanORM)"]
    DB --> SQLite["SQLite (better-sqlite3) / MariaDB"]
```

## 3. 源码阅读路线

### Step 1：服务端入口与引导流程

从 `server/server.js` 入手，了解服务启动时的 Node.js 版本强校验、`.env` 加载、`UptimeKumaServer` 单例获取，以及异步主流程如何依次完成数据目录创建、`SetupDatabase` 数据库选型引导、`initDatabase` 连接、Better Auth 初始化与 `initAfterDatabaseReady` 准备（[`server/server.js#L214-L247`](https://github.com/louislam/uptime-kuma/blob/40e3957cdcfda5ae4e32750d8f723bfa664123d3/server/server.js#L214-L247)）。

**源码定位**：[`server/server.js#L214-L247`](https://github.com/louislam/uptime-kuma/blob/40e3957cdcfda5ae4e32750d8f723bfa664123d3/server/server.js#L214-L247)（`SetupDatabase`）

### Step 2：HTTP 路由挂载与 Socket\.IO 鉴权

继续阅读 `server/server.js` 的路由与 Socket 注册部分：Express 依次挂载 `/metrics` Prometheus 端点、`expressStaticGzip` 前端构建产物、`apiRouter`、`mcpRouter`、`statusPageRouter` 与 `betterAuthRouter`；随后在 `io.on("connection")` 中完成基于 Cookie Session 或 API Key 的实时连接鉴权与事件监听（[`server/server.js#L360-L415`](https://github.com/louislam/uptime-kuma/blob/40e3957cdcfda5ae4e32750d8f723bfa664123d3/server/server.js#L360-L415)）。

**源码定位**：[`server/server.js#L360-L415`](https://github.com/louislam/uptime-kuma/blob/40e3957cdcfda5ae4e32750d8f723bfa664123d3/server/server.js#L360-L415)（`mcpRouter`）

### Step 3：UptimeKumaServer 单例与监控类型注册

阅读 `server/uptime-kuma-server.ts`，掌握 `UptimeKumaServer` 单例如何封装 HTTP/HTTPS 服务器与 Socket.IO 实例、维护 `monitorList` 与 `maintenanceList` 内存映射，并在构造函数中集中实例化并注册 27 种 `MonitorType`（[`server/uptime-kuma-server.ts#L113-L141`](https://github.com/louislam/uptime-kuma/blob/40e3957cdcfda5ae4e32750d8f723bfa664123d3/server/uptime-kuma-server.ts#L113-L141)）。

**源码定位**：[`server/uptime-kuma-server.ts#L113-L141`](https://github.com/louislam/uptime-kuma/blob/40e3957cdcfda5ae4e32750d8f723bfa664123d3/server/uptime-kuma-server.ts#L113-L141)（`UptimeKumaServer`）

### Step 4：Monitor 核心心跳调度与探测执行

深入 `server/model/monitor.js` 的 `start(io)` 方法，追踪 `scheduleHeartbeat` 与 `beat()` 异步探测循环：包括读取前一次心跳重试计数、维护期短路判断（`isUnderMaintenance`）、HTTP 认证头（Basic/Bearer/OAuth2-CC/mTLS）与代理 Agent 组装，以及请求发出与响应耗时统计（[`server/model/monitor.js#L480-L719`](https://github.com/louislam/uptime-kuma/blob/40e3957cdcfda5ae4e32750d8f723bfa664123d3/server/model/monitor.js#L480-L719)）。

**源码定位**：[`server/model/monitor.js#L480-L719`](https://github.com/louislam/uptime-kuma/blob/40e3957cdcfda5ae4e32750d8f723bfa664123d3/server/model/monitor.js#L480-L719)（`scheduleHeartbeat`）

### Step 5：多数据库抽象与持久化目录管理

最后查看 `server/database.js`，了解 `Database` 类如何统一规划 `dataDir`、`uploadDir`、`screenshotDir` 与 `dockerTLSDir` 持久化目录（[`server/database.js#L149-L176`](https://github.com/louislam/uptime-kuma/blob/40e3957cdcfda5ae4e32750d8f723bfa664123d3/server/database.js#L149-L176)），并结合 `knex` 迁移与 `redbean-node` ORM 同时支撑 SQLite 与 MariaDB 存储后端。

**源码定位**：[`server/database.js#L149-L176`](https://github.com/louislam/uptime-kuma/blob/40e3957cdcfda5ae4e32750d8f723bfa664123d3/server/database.js#L149-L176)（`initDataDir`）

## 4. 3 个值得借鉴的工程亮点

### 亮点 1：利用 keylog 事件无侵入捕获 HTTPS 底层 TLS 证书信息

Axios 本身不直接暴露底层 TLS 握手后的证书链信息。`Monitor.prototype.start` 在构造 HTTPS 请求时，通过在 `options.httpsAgent` 上监听一次性的 `keylog` 事件获取底层 `tlsSocket`，再挂载 `secureConnect` 回调调用 `readTlsInfo` 提取证书元数据并触发 `handleTlsInfo`（[`server/model/monitor.js#L702-L710`](https://github.com/louislam/uptime-kuma/blob/40e3957cdcfda5ae4e32750d8f723bfa664123d3/server/model/monitor.js#L702-L710)）。这一设计在零额外网络握手开销的前提下，将 SSL 证书有效期监控无缝融合进常规 HTTP 探测流程。

**源码定位**：[`server/model/monitor.js#L702-L710`](https://github.com/louislam/uptime-kuma/blob/40e3957cdcfda5ae4e32750d8f723bfa664123d3/server/model/monitor.js#L702-L710)（`readTlsInfo`）

### 亮点 2：规避 Node\.js 定时器溢出与 TLS 会话复用的探测可靠性设计

首先，文件顶部引入 `unlimited-timeout` 替代 Node.js 原生 `setTimeout`（[`server/model/monitor.js#L3-L3`](https://github.com/louislam/uptime-kuma/blob/40e3957cdcfda5ae4e32750d8f723bfa664123d3/server/model/monitor.js#L3-L3)），规避监控间隔或延迟超过 24.8 天时 32 位有符号整数溢出的隐患。其次，在构建 `httpsAgentOptions` 时显式设置 `maxCachedSessions: 0` 禁用 TLS 会话复用（[`server/model/monitor.js#L594-L600`](https://github.com/louislam/uptime-kuma/blob/40e3957cdcfda5ae4e32750d8f723bfa664123d3/server/model/monitor.js#L594-L600)），并配合 `HttpsCookieAgent` 与独立 `CookieJar`（[`server/model/monitor.js#L681-L688`](https://github.com/louislam/uptime-kuma/blob/40e3957cdcfda5ae4e32750d8f723bfa664123d3/server/model/monitor.js#L681-L688)），确保每次心跳探测都能真实走完 TLS 握手与独立会话验证，避免假阳性。

**源码定位**：[`server/model/monitor.js#L594-L606`](https://github.com/louislam/uptime-kuma/blob/40e3957cdcfda5ae4e32750d8f723bfa664123d3/server/model/monitor.js#L594-L606)（`httpsAgentOptions`）

### 亮点 3：Socket\.IO 双阶段载荷压缩与防 N\+1 预加载序列化

`UptimeKumaServer` 在初始化 Socket.IO 时同时启用了 `perMessageDeflate` 与 `httpCompression`（阈值均设为 1024 字节），以压缩登录瞬间数 MB 的全量初始化载荷，防止客户端在尚未升级到 WebSocket 的 polling 阶段接收未压缩大报文（[`server/uptime-kuma-server.ts#L152-L162`](https://github.com/louislam/uptime-kuma/blob/40e3957cdcfda5ae4e32750d8f723bfa664123d3/server/uptime-kuma-server.ts#L152-L162)）。同时，`Monitor.prototype.toJSON` 接收外部批量查询好的 `preloadData`（`paths`、`childrenIDs`、`tags`、`notifications` 等 `Map`），在序列化阶段彻底消除 N+1 数据库查询（[`server/model/monitor.js#L121-L176`](https://github.com/louislam/uptime-kuma/blob/40e3957cdcfda5ae4e32750d8f723bfa664123d3/server/model/monitor.js#L121-L176)）。

**源码定位**：[`server/uptime-kuma-server.ts#L152-L162`](https://github.com/louislam/uptime-kuma/blob/40e3957cdcfda5ae4e32750d8f723bfa664123d3/server/uptime-kuma-server.ts#L152-L162)（`httpCompression`）

## 5. 选型边界与同类对比

在自托管（Self-hosted）可用性监控与状态页领域，Uptime Kuma 与以下代表性开源项目存在明确的定位差异与选型边界：

| 对比维度 | `louislam/uptime-kuma` | `TwiN/gatus` | `upptime/upptime` | `statping-ng/statping-ng` | `netdata/netdata` |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **实现栈** | Node.js + Socket.IO + Vue | Go + Vue | GitHub Actions + 静态站点 | Go + Vue | C / C++ / Go |
| **配置方式** | Web UI 实时交互配置 | YAML 声明式配置 | Git 仓库 YAML 配置 | Web UI + 数据库 | Agent 自动发现 + 配置文件 |
| **最小探测间隔** | 支持 20 秒级及更低 | 秒级（可配置） | 受限于 Actions（通常 >= 5 分钟） | 秒级 | 秒级（偏系统指标） |
| **核心优势** | 90+ 通知渠道、丰富监控类型、开箱即用 | 极低内存占用、适合 GitOps/K8s | 零服务器运维成本 | 轻量单二进制部署 | 主机/内核级高颗粒度指标 |

### 选型建议

- **选择 Uptime Kuma**：需要开箱即用的可视化仪表盘、多域名映射状态页、丰富的通知生态（如企业微信、飞书、Telegram、Discord 等），或需要探测内网服务、Docker 容器、真实浏览器渲染与数据库连通性。
- **选择 `TwiN/gatus`**：偏好基础设施即代码（IaC），希望通过单一 YAML 文件和极小内存占用（几十 MB）在 Kubernetes 中声明式管理健康检查。
- **选择 `upptime/upptime`**：仅监控公网服务且不愿维护任何常驻服务器，可接受分钟级延迟。
- **选择 `netdata/netdata`**：关注 CPU、内存、磁盘 I/O 等主机内部可观测性指标而非外部黑盒可用性；在生产环境中常与 Uptime Kuma 互补部署。

## 6. 项目健康度

- **代码规范与自动化测试**：`package.json` 中配置了完整的 `eslint`、`stylelint`（`--max-warnings 0`）与 `prettier` 校验链路；测试体系覆盖基于 Node.js 原生测试运行器的后端单元测试（`test-backend`，带覆盖率收集）以及基于 Playwright 的 E2E 测试（`test-e2e`）。
- **渐进式 TypeScript 迁移**：当前 3.0.0-beta.4 主干处于 JavaScript（约 75%）向 TypeScript（约 14%）的渐进迁移期。核心容器 `server/uptime-kuma-server.ts` 与认证模块 `server/better-auth.ts` 已采用 TypeScript，但 `server/model/monitor.js`（2259 行）与 `server/server.js`（1710 行）仍为体量较大的单文件 JS，后续仍有模块化拆分与类型化的演进空间。
- **数据层可维护性**：数据库迁移已从早期 `Database.patchList`（[`server/database.js#L82-L127`](https://github.com/louislam/uptime-kuma/blob/40e3957cdcfda5ae4e32750d8f723bfa664123d3/server/database.js#L82-L127)）的手工 SQL 补丁模式平稳演进至 `db/knex_migrations/` 标准化版本管理，同时兼容 SQLite 与 MariaDB，整体架构演进路径清晰。
