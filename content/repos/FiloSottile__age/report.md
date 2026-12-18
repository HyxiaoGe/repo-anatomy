# FiloSottile/age 源码导读

> 一个简单、现代且安全的文件加密工具、规范与 Go 语言库，主打显式小巧密钥、后量子混合加密、零配置选项与 UNIX 管道组合能力。

- **主语言**：Go
- **领域**：安全
- **阅读难度**：进阶
- **核心入口**：`age.go`, `primitives.go`, `pq.go`, `x25519.go`, `scrypt.go`, `internal/format/format.go`, `internal/stream/stream.go`, `plugin/client.go`, `cmd/age/age.go`
- **同类竞品**：`str4d/rage`, `FiloSottile/typage`
- **生成信息**：由 `google/gemini-4-hydrogen` 基于 commit `27282b6` 生成于 2026-12-18

## 1. 一句话定位与走红背景

`FiloSottile/age`（发音为 `[aɡe̞]`）是由 Filippo Valsorda（Go 安全团队前负责人）与 Ben Cartwright-Cox 共同设计的现代文件加密工具、格式规范（`age-encryption.org/v1`）及 Go 语言库。它的核心目标是取代复杂、充满历史包袱的 GPG，提供“显式小巧密钥、零配置选项、UNIX 管道可组合”的纯粹文件加密体验。

项目目前在 GitHub 上拥有 **24,952 Stars** 和 **714 Forks**，已被 Homebrew、Debian、Ubuntu、Alpine、Arch 等主流操作系统官方仓库收录，并衍生出 Rust 实现（`str4d/rage`）、TypeScript 实现（`FiloSottile/typage`）及硬件 YubiKey 插件生态。在最新的 **v1.4.0** 版本中，作者基于对量子计算密码分析时间线的最新评估，正式将基于 `MLKEM768-X25519` 的后量子混合密钥（`HybridRecipient` / `HybridIdentity`）作为默认推荐密钥类型，以抵御“先窃取、后解密（Harvest Now, Decrypt Later）”的未来量子威胁。

## 2. 核心架构图

`age` 在架构上严格遵循“文件头（Header）+ 载荷（Payload）”的双层加密模型，实现了密钥封装（KEM/Wrap）与数据流加密（DEM/STREAM）的完全解耦：

1. **接口抽象层（`age.go`）**：定义极简的 `Recipient`（`Wrap`）与 `Identity`（`Unwrap`）接口，以及可选的 `RecipientWithLabels` 标签约束接口。所有接收者类型（`HybridRecipient`、`X25519Recipient`、`ScryptRecipient`、`plugin.Recipient`）均向同一个随机生成的 16 字节 `fileKey` 封装密钥。
2. **协议格式层（`internal/format/format.go`）**：负责文本化的 Header 序列化与解析。Header 以 `age-encryption.org/v1\n` 开头，包含若干以 `->` 开头的 `Stanza`（每个 Stanza 携带接收者类型、参数和 64 列换行的无填充 Base64 密文体），最后以 `--- <MAC>\n` 结尾。其中 MAC 是使用 `fileKey` 通过 HKDF-SHA256 派生的密钥对整个 Header 计算的 HMAC-SHA256（[`primitives.go#L52-L63`](https://github.com/FiloSottile/age/blob/27282b6f4feedd127d810e21e119d1ca61fcbadb/primitives.go#L52-L63)）。
3. **流式载荷层（`internal/stream/stream.go`）**：紧跟在 Header 之后的是 16 字节随机 `nonce`，通过 `streamKey(fileKey, nonce)` 派生出 32 字节密钥（[`primitives.go#L65-L72`](https://github.com/FiloSottile/age/blob/27282b6f4feedd127d810e21e119d1ca61fcbadb/primitives.go#L65-L72)），随后使用 64 KiB 分块的 STREAM 方案（ChaCha20-Poly1305）对任意长度的数据流进行认证加密或解密。
4. **CLI 与插件生态（`cmd/age/age.go`、`plugin/client.go`）**：CLI 负责解析参数、处理 Armor（PEM 编码）及多身份文件；当遇到第三方密钥（如硬件 Token）时，通过标准输入输出上的 Stanza 文本协议与外部 `age-plugin-*` 进程通信。

```mermaid
flowchart TD
    Input["明文输入流 / CLI 参数"] --> GenKey["生成 16B 随机 fileKey"]
    GenKey --> Wrap["遍历 Recipients 调用 WrapWithLabels"]
    Wrap -->|"HybridRecipient (mlkem768x25519)"| StanzaPQ["生成后量子混合 Stanza"]
    Wrap -->|"X25519Recipient (X25519)"| StanzaX["生成经典 ECDH Stanza"]
    Wrap -->|"ScryptRecipient (scrypt)"| StanzaS["生成口令派生 Stanza"]
    Wrap -->|"plugin.Recipient"| StanzaP["通过子进程 Stanza 协议生成"]
    StanzaPQ & StanzaX & StanzaS & StanzaP --> LabelCheck{"校验所有 Recipient Labels 一致性"}
    LabelCheck -->|"不一致 (如混用 PQ 与经典密钥)"| ErrOut["拒绝加密并报错"]
    LabelCheck -->|"一致"| HeaderMAC["HKDF 派生密钥计算 Header HMAC-SHA256"]
    HeaderMAC --> WriteHdr["写入 Header (age-encryption.org/v1 + Stanzas + --- MAC)"]
    WriteHdr --> Nonce["生成并写入 16B 随机 streamNonce"]
    Nonce --> DeriveStream["HKDF(fileKey, streamNonce, 'payload') 派生 streamKey"]
    DeriveStream --> StreamEnc["STREAM 64KiB 分块 ChaCha20-Poly1305 加密"]
    StreamEnc --> Output["输出 .age 密文流"]
```

## 3. 源码阅读路线

### Step 1：核心 API 与加解密主流程

从 `age.go` 的包注释与核心接口 `Recipient`、`Identity` 入手，理解 age 如何通过随机 16 字节 `fileKey` 解耦密钥管理与载荷加密。重点阅读 `Encrypt` 如何封装 Header 并写入 `streamNonce`，以及 `Decrypt` 与 `decryptHdr` 如何优先尝试原生非交互式身份（如 X25519/Hybrid/Scrypt）再尝试插件，并在解密出 `fileKey` 后立即校验 Header MAC。

**源码定位**：[`age.go#L149-L175`](https://github.com/FiloSottile/age/blob/27282b6f4feedd127d810e21e119d1ca61fcbadb/age.go#L149-L175)（`Encrypt`）；[`age.go#L243-L268`](https://github.com/FiloSottile/age/blob/27282b6f4feedd127d810e21e119d1ca61fcbadb/age.go#L243-L268)（`Decrypt`）；[`age.go#L321-L377`](https://github.com/FiloSottile/age/blob/27282b6f4feedd127d810e21e119d1ca61fcbadb/age.go#L321-L377)（`decryptHdr`）

### Step 2：密码学原语与密钥派生

精读 `primitives.go` 仅 72 行的密码学原语封装：使用固定全零 Nonce 的一次性密钥 `aeadEncrypt` / `aeadDecrypt`（ChaCha20-Poly1305），以及基于 HKDF-SHA256 的两处关键密钥派生——`headerMAC`（使用 `"header"` 作为 info）和 `streamKey`（使用 `nonce` 作为 salt、`"payload"` 作为 info）。

**源码定位**：[`primitives.go#L18-L72`](https://github.com/FiloSottile/age/blob/27282b6f4feedd127d810e21e119d1ca61fcbadb/primitives.go#L18-L72)（`aeadEncrypt`）

### Step 3：经典 X25519 与后量子 MLKEM768\-X25519 密钥实现

对比阅读经典密钥 `x25519.go` 与 v1.3.0 引入、v1.4.0 起设为默认的后量子混合密钥 `pq.go`。前者使用临时密钥对做 Curve25519 ECDH 并结合双方公钥作为 salt 派生封装密钥；后者基于 `filippo.io/hpke` 实现 `MLKEM768-X25519` 混合 KEM，并通过 `WrapWithLabels` 返回 `"postquantum"` 标签以阻止与非后量子接收者混用。

**源码定位**：[`x25519.go#L68-L104`](https://github.com/FiloSottile/age/blob/27282b6f4feedd127d810e21e119d1ca61fcbadb/x25519.go#L68-L104)（`Wrap`）；[`pq.go#L71-L88`](https://github.com/FiloSottile/age/blob/27282b6f4feedd127d810e21e119d1ca61fcbadb/pq.go#L71-L88)（`WrapWithLabels`）；[`pq.go#L143-L169`](https://github.com/FiloSottile/age/blob/27282b6f4feedd127d810e21e119d1ca61fcbadb/pq.go#L143-L169)（`unwrap`）

### Step 4：无歧义文本 Header 格式编解码

深入 `internal/format/format.go`，查看文本 Header 的严格编解码规范：`WrappedBase64Encoder` 如何按 64 字符换行输出无填充 Base64，`StanzaReader.ReadStanza` 如何要求主体必须以短行结束，以及 `Parse` 如何通过 `headerReader` 限制头部总大小并回退 `bufio.Reader` 的预读缓冲区以无缝衔接后续载荷流。

**源码定位**：[`internal/format/format.go#L111-L171`](https://github.com/FiloSottile/age/blob/27282b6f4feedd127d810e21e119d1ca61fcbadb/internal/format/format.go#L111-L171)（`Marshal`）；[`internal/format/format.go#L300-L368`](https://github.com/FiloSottile/age/blob/27282b6f4feedd127d810e21e119d1ca61fcbadb/internal/format/format.go#L300-L368)（`Parse`）

### Step 5：STREAM 64KiB 分块流式加解密引擎

阅读 `internal/stream/stream.go`，了解 64 KiB 分块流式加解密的状态机设计：`EncryptWriter` 始终缓存一个完整分块直到确认还有后续数据才不带末块标记刷新，确保在 `Close()` 时能准确打上 `lastChunkFlag`；`DecryptReader` 则通过 12 字节递增 Nonce 与末块标记精确校验数据完整性与 EOF 边界。

**源码定位**：[`internal/stream/stream.go#L185-L250`](https://github.com/FiloSottile/age/blob/27282b6f4feedd127d810e21e119d1ca61fcbadb/internal/stream/stream.go#L185-L250)（`EncryptWriter`）；[`internal/stream/stream.go#L51-L158`](https://github.com/FiloSottile/age/blob/27282b6f4feedd127d810e21e119d1ca61fcbadb/internal/stream/stream.go#L51-L158)（`DecryptReader`）

### Step 6：外部插件协议与 CLI 交互入口

最后浏览 `plugin/client.go` 与 `cmd/age/age.go`。前者展示了 age 如何通过 `age-plugin-<name>` 子进程和基于 Stanza 的双阶段交互协议（支持 GREASE 填充与终端 UI 提示）扩展硬件密钥；后者展示了 CLI 如何组织 `-r`/`-R`/`-i`/`-j`/`-a`/`-p` 等参数并提供友好的误操作提示。

**源码定位**：[`plugin/client.go#L72-L171`](https://github.com/FiloSottile/age/blob/27282b6f4feedd127d810e21e119d1ca61fcbadb/plugin/client.go#L72-L171)（`WrapWithLabels`）；[`cmd/age/age.go#L108-L182`](https://github.com/FiloSottile/age/blob/27282b6f4feedd127d810e21e119d1ca61fcbadb/cmd/age/age.go#L108-L182)（`main`）

## 4. 3 个值得借鉴的工程亮点

### 亮点 1：基于 RecipientWithLabels 的密码学降级与混用防护

加密文件若同时包含后量子密钥和经典 X25519 密钥，量子攻击者只需攻破经典密钥即可解密整个文件，导致后量子防护形同虚设。`age` 设计了可选接口 `RecipientWithLabels`（[`age.go#L100-L102`](https://github.com/FiloSottile/age/blob/27282b6f4feedd127d810e21e119d1ca61fcbadb/age.go#L100-L102)），要求一次加密中所有接收者返回的标签集合必须完全一致（[`age.go#L131-L136`](https://github.com/FiloSottile/age/blob/27282b6f4feedd127d810e21e119d1ca61fcbadb/age.go#L131-L136)）。例如 `HybridRecipient` 返回 `["postquantum"]`（[`pq.go#L71-L88`](https://github.com/FiloSottile/age/blob/27282b6f4feedd127d810e21e119d1ca61fcbadb/pq.go#L71-L88)），而 `X25519Recipient` 返回空集合，二者混用会触发 `incompatibleLabelsError` 直接拒绝加密；`ScryptRecipient` 则额外返回一个 16 字节随机标签（[`scrypt.go#L102-L112`](https://github.com/FiloSottile/age/blob/27282b6f4feedd127d810e21e119d1ca61fcbadb/scrypt.go#L102-L112)），从机制上强制口令加密只能作为唯一接收者，防止他人篡改文件后仍能通过口令解密，破坏口令认证语义。

**源码定位**：[`age.go#L125-L140`](https://github.com/FiloSottile/age/blob/27282b6f4feedd127d810e21e119d1ca61fcbadb/age.go#L125-L140)（`incompatibleLabelsError`）；[`pq.go#L71-L88`](https://github.com/FiloSottile/age/blob/27282b6f4feedd127d810e21e119d1ca61fcbadb/pq.go#L71-L88)（`WrapWithLabels`）；[`scrypt.go#L102-L112`](https://github.com/FiloSottile/age/blob/27282b6f4feedd127d810e21e119d1ca61fcbadb/scrypt.go#L102-L112)（`WrapWithLabels`）

### 亮点 2：STREAM 分块流式加密与末块防截断状态机

流式加密最常见的漏洞是攻击者截断密文尾部或重排分块。`internal/stream` 将载荷切分为固定 64 KiB 分块，使用 12 字节 Nonce（前 11 字节为大端递增分块序号，第 12 字节为末块标志位 `0x01`）。写入时只有调用 `Close()` 才会打上 `lastChunkFlag` 标记；读取时若遇到不足 64 KiB 的分块则直接置位末块标记解密，若读满一个完整分块且普通解密失败，则自动回退尝试用 `lastChunkFlag` 解密以兼容“恰好 64 KiB 倍数”的末块（[`internal/stream/stream.go#L142-L153`](https://github.com/FiloSottile/age/blob/27282b6f4feedd127d810e21e119d1ca61fcbadb/internal/stream/stream.go#L142-L153)）。此外，在末块解密成功后还会立即试读 1 字节以确认底层流已到达 `EOF`（[`internal/stream/stream.go#L98-L110`](https://github.com/FiloSottile/age/blob/27282b6f4feedd127d810e21e119d1ca61fcbadb/internal/stream/stream.go#L98-L110)），彻底杜绝尾部注入额外数据的可能。

**源码定位**：[`internal/stream/stream.go#L118-L158`](https://github.com/FiloSottile/age/blob/27282b6f4feedd127d810e21e119d1ca61fcbadb/internal/stream/stream.go#L118-L158)（`readChunk`）；[`internal/stream/stream.go#L98-L113`](https://github.com/FiloSottile/age/blob/27282b6f4feedd127d810e21e119d1ca61fcbadb/internal/stream/stream.go#L98-L113)（`Read`）；[`internal/stream/stream.go#L160-L179`](https://github.com/FiloSottile/age/blob/27282b6f4feedd127d810e21e119d1ca61fcbadb/internal/stream/stream.go#L160-L179)（`setLastChunkFlag`）

### 亮点 3：防可塑性格式解析与多密钥攻击缓解

密码学协议中“格式可塑性（Malleability）”常导致签名/MAC 绕过或解析器歧义。`age` 在格式层禁用 Go 标准库默认允许换行符的 Base64 解码，显式拒绝 `\n` 和 `\r`（[`internal/format/format.go#L33-L39`](https://github.com/FiloSottile/age/blob/27282b6f4feedd127d810e21e119d1ca61fcbadb/internal/format/format.go#L33-L39)），并强制 Stanza 主体必须以短行结尾（[`internal/format/format.go#L224-L227`](https://github.com/FiloSottile/age/blob/27282b6f4feedd127d810e21e119d1ca61fcbadb/internal/format/format.go#L224-L227)）；同时对 Header 施加了 `maxHeaderBytes`（2 MiB）、`maxRecipientStanzas`（1024）和 `maxStanzaArgs`（128）的硬上限，防止恶意构造超大头部的 DoS 攻击。在原语层，`aeadDecrypt` 严格校验密文长度必须精确等于预期明文长度加上 AEAD Tag 开销（[`primitives.go#L40-L50`](https://github.com/FiloSottile/age/blob/27282b6f4feedd127d810e21e119d1ca61fcbadb/primitives.go#L40-L50)），从而有效缓解针对多密钥的密文构造攻击（Multi-key attacks）。

**源码定位**：[`primitives.go#L35-L50`](https://github.com/FiloSottile/age/blob/27282b6f4feedd127d810e21e119d1ca61fcbadb/primitives.go#L35-L50)（`aeadDecrypt`）；[`internal/format/format.go#L33-L39`](https://github.com/FiloSottile/age/blob/27282b6f4feedd127d810e21e119d1ca61fcbadb/internal/format/format.go#L33-L39)（`DecodeString`）；[`internal/format/format.go#L235-L240`](https://github.com/FiloSottile/age/blob/27282b6f4feedd127d810e21e119d1ca61fcbadb/internal/format/format.go#L235-L240)（`maxHeaderBytes`）

## 5. 选型边界与同类对比

在文件加密与密钥管理领域，`age` 的定位非常克制且明确，与其他主流工具的边界如下：

- **对比 GnuPG / OpenPGP**：OpenPGP 历史包袱沉重，集成了复杂的信任网（Web of Trust）、密钥服务器、多种加密算法协商和邮箱签名体系；`age` 移除了所有配置项与算法协商，密钥仅是一行可复制的 Bech32 字符串，专注“静态文件/数据流加密”这一件事。
- **对比 Mozilla SOPS**：SOPS 专注于加密结构化配置文件（YAML/JSON/ENV）中的部分字段（保留键名明文以便 Git Diff），底层本身就可以将 `age` 作为其密钥后端之一；而 `age` 是通用的二进制/流式文件加密工具与库。
- **对比 OpenSSL 命令行**：OpenSSL `enc` 长期存在默认口令派生参数弱、缺乏认证加密（早期模式容易被篡改）以及参数组合易出错的问题；`age` 强制使用现代 AEAD（ChaCha20-Poly1305）和强口令派生（scrypt），并自带 Header MAC 与防截断校验，开箱即安全。
- **age 生态内的互通实现**：
  - `str4d/rage`：由 `@str4d` 维护的 Rust 语言完整实现，与 `FiloSottile/age` 在格式规范与测试向量上完全互通，适合需要 Rust 原生集成或极低内存占用的场景。
  - `FiloSottile/typage`：TypeScript 实现，支持在浏览器、Node.js、Deno 和 Bun 中运行，适合 Web 前端或全栈 JS 场景。
  - `FiloSottile/age`（本仓库）作为官方参考实现与 Go 标准库风格的代码库，在 Go 服务端集成、CLI 易用性以及最新的后量子混合密钥（`v1.4.0`）支持上最为领先。

## 6. 项目健康度

- **代码结构与规模**：全仓 100% Go 语言编写（共 48 个文件），包划分极其清晰，外部依赖极少（仅依赖 `filippo.io/edwards25519`、`filippo.io/hpke`、`filippo.io/nistec` 与 `golang.org/x/crypto` 等核心密码学库），无冗余框架依赖。
- **测试与规范一致性**：项目包含针对核心加解密、格式解析、流式分块及各类密钥的单元测试，并引入了 `c2sp.org/CCTV/age` 社区一致性测试向量与 `testkit_test.go`，以及专门的 `.github/workflows/interop.yml` 跨实现互通测试流水线，确保二进制格式与规范零偏差。
- **工程演进与文档**：在 `v1.3.0` 引入 `MLKEM768-X25519` 后量子混合密钥，并在最新的 `v1.4.0` 中把它设为 `age-keygen` 的默认密钥，同时保留平滑的向后兼容策略；同时在 `doc/` 目录下维护了完整的 `ronn` 与 `man` 手册，代码注释详尽（包括安全边界与抗攻击原因说明），工程成熟度极高。
