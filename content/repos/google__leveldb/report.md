# google/leveldb 源码导读

> Google 开源的经典单机嵌入式有序 KV 存储引擎，基于 LSM\-Tree 架构实现高吞吐写入、MVCC 快照隔离与范围扫描。

- **主语言**：C\+\+
- **领域**：数据库与存储
- **阅读难度**：深入
- **核心入口**：`include/leveldb/db.h`, `db/db_impl.cc`, `db/memtable.cc`, `db/skiplist.h`, `db/version_set.h`, `table/table.cc`, `util/cache.cc`
- **同类竞品**：`facebook/rocksdb`, `cockroachdb/pebble`, `syndtr/goleveldb`, `etcd-io/bbolt`
- **生成信息**：由 `google/gemini-4-hydrogen` 基于 commit `2946558` 生成于 2026-12-18

## 1. 一句话定位与走红背景

**一句话定位**：Google 开源的高性能单机嵌入式有序 Key-Value 存储引擎，以极简的 C++ 代码实现了经典的 LSM-Tree 存储架构。

**走红背景与历史地位**：LevelDB 由 Google 传奇工程师 Sanjay Ghemawat 与 Jeff Dean（Bigtable 与 MapReduce 核心设计者）主导开发，最初源于 Chrome 浏览器对 IndexedDB 底层存储引擎的需求。截至目前，仓库在 GitHub 上已获得 **39,632 Stars** 与 **8,250 Forks**，最新版本为 `1.23`。它首次以简洁、清晰、自包含的工程代码将 Bigtable 单机存储核心（WAL + MemTable + SSTable + Multi-level Compaction）完整呈现给开源社区，直接催生了 `facebook/rocksdb`、`cockroachdb/pebble`、`syndtr/goleveldb` 等一众知名存储引擎，成为现代分布式数据库与存储系统工程师必读的教科书级源码。

## 2. 核心架构图

LevelDB 采用经典的 **LSM-Tree（Log-Structured Merge-Tree）** 分层存储架构，将随机写转化为顺序追加写，并通过后台异步归并（Compaction）维持有序性与空间利用率：

1. **写入链路（WAL + MemTable）**：所有 `Put`、`Delete` 与 `WriteBatch` 请求均通过 `DBImpl::Write` 进入 `writers_` 排队合并，先顺序追加到预写日志 `log::Writer`（WAL），再写入内存中的 `MemTable`（底层为基于 `Arena` 内存池的 `SkipList`）。当 `MemTable` 达到 `write_buffer_size` 阈值后，会冻结为只读的 `imm_`（Immutable MemTable），并唤醒后台线程将其刷盘为 L0 层的 SSTable。
2. **读取链路（多层检索 + 缓存加速）**：`DBImpl::Get` 按从新到旧的顺序依次检索 `mem_`、`imm_` 以及磁盘上的当前 `Version`（L0~Ln）。L0 层 SSTable 之间 Key 范围可能重叠，需按文件新旧逐一查找；L1 及以上各层内部 Key 范围互不重叠，可通过二分查找定位目标文件。`Table::InternalGet` 会先查 `index_block` 并结合布隆过滤器 `FilterBlockReader` 过滤不存在的 Key，再通过 `ShardedLRUCache`（Block Cache）读取数据块。
3. **版本控制与 Compaction**：`VersionSet` 维护了多版本文件视图链表，通过 `VersionEdit` 增量记录文件增删并持久化到 `MANIFEST` 文件，从而让读请求和存活的迭代器在 Compaction 后仍能访问一致的文件视图（`Snapshot` 本身由序列号与 `SnapshotList` 实现）。后台 `BackgroundCompaction` 负责将 `imm_` 刷盘以及执行跨层多路归并，清理过期版本和 `kTypeDeletion` 删除墓碑。

```mermaid
flowchart TD
    Client["客户端 Put / Delete / Write / Get"] --> Write["DBImpl::Write() 写入队列"]
    Client --> Read["DBImpl::Get() 读取链路"]

    Write --> WAL["WAL 预写日志 log::Writer"]
    Write --> Mem["MemTable (SkipList + Arena)"]
    Mem -->|"写满冻结"| Imm["Immutable MemTable (imm_)"]

    Imm -->|"后台刷盘 CompactMemTable"| L0["SSTable Level 0 (Key 可重叠)"]
    L0 -->|"DoCompactionWork 多路归并"| L1["SSTable Level 1..N (Key 有序不重叠)"]

    L0 -.->|"VersionEdit 记录"| VS["VersionSet & MANIFEST"]
    L1 -.->|"VersionEdit 记录"| VS

    Read --> Mem
    Read --> Imm
    Read -->|"按当前 Version 逐层查找"| L0
    Read -->|"二分定位 + BloomFilter"| L1
    L1 -->|"BlockReader"| Cache["ShardedLRUCache (16 分片块缓存)"]
```

## 3. 源码阅读路线

### Step 1：对外契约与核心能力边界

从公开抽象接口 `include/leveldb/db.h` 入手，建立对 LevelDB 能力边界的整体认知。`DB` 类定义了 `Open`、`Put`、`Delete`、`Write`（原子批量写）、`Get`、`NewIterator`（有序双向遍历）以及 `GetSnapshot` / `ReleaseSnapshot`（一致性快照）和 `CompactRange`（手动压缩）等全部核心契约。值得注意的是，`DB` 接口本身是线程安全的，内部通过序列号与不可变视图隔离并发读写。

**源码定位**：[`include/leveldb/db.h#L46-L88`](https://github.com/google/leveldb/blob/29465588d3dfdc80fba5e198037582b8fdb5dd60/include/leveldb/db.h#L46-L88)（`LEVELDB_EXPORT DB`）；[`include/leveldb/db.h#L96-L147`](https://github.com/google/leveldb/blob/29465588d3dfdc80fba5e198037582b8fdb5dd60/include/leveldb/db.h#L96-L147)（`NewIterator`）

### Step 2：写入链路：Group Commit 与 MemTable 编码

追踪写入路径 `DBImpl::Write` [`db/db_impl.cc#L1206-L1277`](https://github.com/google/leveldb/blob/29465588d3dfdc80fba5e198037582b8fdb5dd60/db/db_impl.cc#L1206-L1277)。多个并发写入者会在 `writers_` 队列中排队，由队首线程通过 `BuildBatchGroup` 合并相邻批次并分配递增的全局序列号 `last_sequence`。随后在释放 `mutex_` 的情况下，先将 `WriteBatch` 顺序写入预写日志 `log_->AddRecord`（若开启 `options.sync` 则调用 `logfile_->Sync()`），再调用 `WriteBatchInternal::InsertInto` 写入 `MemTable`。在 `MemTable::Add` [`db/memtable.cc#L76-L100`](https://github.com/google/leveldb/blob/29465588d3dfdc80fba5e198037582b8fdb5dd60/db/memtable.cc#L76-L100) 中，用户 Key、8 字节的 `(sequence << 8) | type` 标签与 Value 被连续编码进 `Arena` 内存池并插入底层的 `SkipList`。

**源码定位**：[`db/db_impl.cc#L1206-L1277`](https://github.com/google/leveldb/blob/29465588d3dfdc80fba5e198037582b8fdb5dd60/db/db_impl.cc#L1206-L1277)（`DBImpl::Write`）；[`db/memtable.cc#L76-L100`](https://github.com/google/leveldb/blob/29465588d3dfdc80fba5e198037582b8fdb5dd60/db/memtable.cc#L76-L100)（`MemTable::Add`）

### Step 3：读取链路：快照语义与多层穿透检索

顺着读取路径 `DBImpl::Get` [`db/db_impl.cc#L1121-L1166`](https://github.com/google/leveldb/blob/29465588d3dfdc80fba5e198037582b8fdb5dd60/db/db_impl.cc#L1121-L1166) 理解 MVCC 快照与多层检索机制。读请求首先获取目标 `SequenceNumber`（指定快照号或当前 `LastSequence()`），在加锁状态下对 `mem_`、`imm_` 与 `versions_->current()` 增加引用计数，随即解锁并发执行查找：构造 `LookupKey` 后依次查询 `mem_->Get`、`imm_->Get` 与 `current->Get`。在 `MemTable::Get` [`db/memtable.cc#L102-L136`](https://github.com/google/leveldb/blob/29465588d3dfdc80fba5e198037582b8fdb5dd60/db/memtable.cc#L102-L136) 中，若命中 `kTypeDeletion` 墓碑标记会直接返回 `Status::NotFound`，从而阻止继续向下穿透读取旧版本。最后还会根据 `UpdateStats` 的结果按需触发 Seek Compaction。

**源码定位**：[`db/db_impl.cc#L1121-L1166`](https://github.com/google/leveldb/blob/29465588d3dfdc80fba5e198037582b8fdb5dd60/db/db_impl.cc#L1121-L1166)（`DBImpl::Get`）；[`db/memtable.cc#L102-L136`](https://github.com/google/leveldb/blob/29465588d3dfdc80fba5e198037582b8fdb5dd60/db/memtable.cc#L102-L136)（`MemTable::Get`）

### Step 4：SSTable 索引、布隆过滤器与块读取

深入磁盘 SSTable 文件格式与读取实现 `table/table.cc`。`Table::Open` [`table/table.cc#L38-L80`](https://github.com/google/leveldb/blob/29465588d3dfdc80fba5e198037582b8fdb5dd60/table/table.cc#L38-L80) 先从文件末尾读取定长 `Footer`，再加载 `index_block` 与可选的布隆过滤器元信息（`ReadMeta`）。点查函数 `Table::InternalGet` [`table/table.cc#L214-L242`](https://github.com/google/leveldb/blob/29465588d3dfdc80fba5e198037582b8fdb5dd60/table/table.cc#L214-L242) 先在 `index_block` 中定位目标 Data Block 的 `BlockHandle`，接着用 `FilterBlockReader::KeyMayMatch` 快速排除必然不存在的 Key，命中后再通过 `Table::BlockReader` 结合 `ShardedLRUCache` 读取并解析 Data Block。范围遍历则通过 `Table::NewIterator` 构造双层迭代器 `NewTwoLevelIterator` 实现。

**源码定位**：[`table/table.cc#L38-L80`](https://github.com/google/leveldb/blob/29465588d3dfdc80fba5e198037582b8fdb5dd60/table/table.cc#L38-L80)（`Table::Open`）；[`table/table.cc#L214-L242`](https://github.com/google/leveldb/blob/29465588d3dfdc80fba5e198037582b8fdb5dd60/table/table.cc#L214-L242)（`Table::InternalGet`）

### Step 5：版本演进与后台 Compaction 状态机

最后聚焦版本管理与后台归并状态机。`VersionSet` [`db/version_set.h#L167-L189`](https://github.com/google/leveldb/blob/29465588d3dfdc80fba5e198037582b8fdb5dd60/db/version_set.h#L167-L189) 维护着所有活跃的 `Version` 链表，通过 `LogAndApply` 将 `VersionEdit` 原子持久化至 `MANIFEST` 并切换 `current_` 指针。后台线程入口 `DBImpl::BackgroundCompaction` [`db/db_impl.cc#L708-L764`](https://github.com/google/leveldb/blob/29465588d3dfdc80fba5e198037582b8fdb5dd60/db/db_impl.cc#L708-L764) 优先处理 `imm_` 刷盘；若无需刷盘则由 `PickCompaction` 选定待合并层级（若无重叠文件则执行零拷贝的 `IsTrivialMove`），否则进入 `DBImpl::DoCompactionWork` [`db/db_impl.cc#L898-L948`](https://github.com/google/leveldb/blob/29465588d3dfdc80fba5e198037582b8fdb5dd60/db/db_impl.cc#L898-L948) 进行多路归并，在归并循环中还会持续检查 `has_imm_` 以优先保障前台写入不被阻塞，并根据最老快照 `smallest_snapshot` 安全清理过期历史版本与删除墓碑。

**源码定位**：[`db/version_set.h#L167-L189`](https://github.com/google/leveldb/blob/29465588d3dfdc80fba5e198037582b8fdb5dd60/db/version_set.h#L167-L189)（`VersionSet`）；[`db/db_impl.cc#L708-L764`](https://github.com/google/leveldb/blob/29465588d3dfdc80fba5e198037582b8fdb5dd60/db/db_impl.cc#L708-L764)（`DBImpl::BackgroundCompaction`）；[`db/db_impl.cc#L898-L948`](https://github.com/google/leveldb/blob/29465588d3dfdc80fba5e198037582b8fdb5dd60/db/db_impl.cc#L898-L948)（`DBImpl::DoCompactionWork`）

## 4. 3 个值得借鉴的工程亮点

### 亮点 1：Writer 队列的 Group Commit 批量合并优化

面对多线程并发写入，LevelDB 没有让每个线程各自争抢磁盘 I/O，而是设计了基于 `writers_` 双向队列的 Group Commit（组提交）机制。所有写入线程封装为 `Writer` 节点入队并等待条件变量，只有队首线程作为 Leader 负责执行写入：它通过 `DBImpl::BuildBatchGroup` 将队列中相邻的多个 `WriteBatch` 合并为一个临时批次，一次性完成 WAL 日志追加与 `MemTable` 插入，最后统一唤醒被合并的 Follower 线程。同时，`BuildBatchGroup` 会严格限制合并上限（当首包 <= 128KB 时上限收窄为 `size + 128KB`），防止小写入被大批量拖慢延迟，且绝不将要求 `sync` 刷盘的写入混入非 `sync` 批次，在吞吐量、延迟方差与数据持久性语义之间取得了精妙平衡。

**源码定位**：[`db/db_impl.cc#L1206-L1277`](https://github.com/google/leveldb/blob/29465588d3dfdc80fba5e198037582b8fdb5dd60/db/db_impl.cc#L1206-L1277)（`DBImpl::Write`）；[`db/db_impl.cc#L1281-L1327`](https://github.com/google/leveldb/blob/29465588d3dfdc80fba5e198037582b8fdb5dd60/db/db_impl.cc#L1281-L1327)（`DBImpl::BuildBatchGroup`）

### 亮点 2：一写多读无锁并发 SkipList 与 Release\-Acquire 内存序

`MemTable` 底层使用的 `SkipList` 针对“单写多读（Single-Writer Multiple-Reader）”并发模型做了无锁读优化。写操作由外层 `DBImpl::Write` 串行保护，而读操作无需任何互斥锁即可并发遍历跳表。其核心保障在于：所有节点内存均从只增不减的 `Arena` 分配，在 `SkipList` 销毁前节点永不释放；同时 `SkipList<Key, Comparator>::Node` 的 `SetNext` 使用 `std::memory_order_release` 原子存储发布新节点指针，读端 `Next` 使用 `std::memory_order_acquire` 原子加载，确保并发读线程一旦观测到新节点指针，就一定能看到该节点已完整初始化的 Key 与底层链路，彻底消除了读路径上的锁竞争。

**源码定位**：[`db/skiplist.h#L143-L177`](https://github.com/google/leveldb/blob/29465588d3dfdc80fba5e198037582b8fdb5dd60/db/skiplist.h#L143-L177)（`SkipList<Key, Comparator>::Node`）

### 亮点 3：16 分片 LRU 缓存与双链表引用计数隔离

Block Cache 与 Table Cache 共用的缓存实现 `ShardedLRUCache` 通过 `kNumShardBits = 4` 将缓存划分为 16 个独立的 `LRUCache` 分片，按 Key 哈希的高 4 位路由，将多线程并发查缓存的锁竞争降低为原来的 1/16。在每个 `LRUCache` 分片内部，还维护了 `lru_` 与 `in_use_` 两条双向循环链表以及自研哈希表 `HandleTable`：仅当缓存项不被任何外部迭代器引用（`refs == 1`）时才停留在 `lru_` 链表中等待淘汰；一旦被外部持有则移入 `in_use_` 链表，保证正在被读取的 Block 不会因容量超限被淘汰（容量淘汰只处理 `lru_` 中 `refs == 1` 的项），即使被 `Erase` 或同 Key 覆盖而移出缓存，其内存也会等到最后一个外部 `Release` 时才真正释放。

**源码定位**：[`util/cache.cc#L151-L197`](https://github.com/google/leveldb/blob/29465588d3dfdc80fba5e198037582b8fdb5dd60/util/cache.cc#L151-L197)（`LRUCache`）；[`util/cache.cc#L350-L415`](https://github.com/google/leveldb/blob/29465588d3dfdc80fba5e198037582b8fdb5dd60/util/cache.cc#L350-L415)（`ShardedLRUCache`）

## 5. 选型边界与同类对比

### 选型边界

LevelDB 定位为**单进程嵌入式有序 KV 存储库**，而非分布式数据库或关系型数据库：
- **适用场景**：需要高吞吐顺序/随机写入、有序范围扫描（`NewIterator`）、自定义 Key 比较器（`Comparator`）以及轻量级本地持久化的场景（如浏览器本地存储、区块链节点状态存储、消息队列元数据引擎）。
- **不适用场景**：不支持 SQL 查询与二级索引；不支持多进程同时打开同一个数据库实例（依赖 `FileLock` 单进程互斥）；不提供内置网络服务端（Client-Server）；在写极少、纯点查且对读延迟极度敏感的场景下，LSM-Tree 的多层查找（读放大）和后台 Compaction 抖动不如 B+Tree 引擎稳定。

### 同类开源项目对比

| 项目 | 语言 | 核心存储结构 | 适用定位与差异 |
| :--- | :--- | :--- | :--- |
| `google/leveldb` | C++ | LSM-Tree | 极简经典实现，代码体积小、依赖少，适合学习 LSM-Tree 原理与轻量嵌入式场景；仅支持单线程后台 Compaction，高并发写入与大数据集下易受 L0 停顿影响。 |
| `facebook/rocksdb` | C++ | LSM-Tree | 基于 LevelDB 分支演进的工业级引擎，支持多线程并行 Compaction、Column Families（列族）、前缀布隆过滤器、事务与更丰富的调优参数，适合高性能服务器端存储，但复杂度显著更高。 |
| `cockroachdb/pebble` | Go | LSM-Tree | 受 LevelDB 与 RocksDB 启发打造的纯 Go 存储引擎，移除了 CGo 开销并针对 CockroachDB 的范围删除与并发读取做了深度优化，是 Go 生态中高性能 LSM-Tree 的代表。 |
| `syndtr/goleveldb` | Go | LSM-Tree | LevelDB 的纯 Go 移植实现，接口与文件格式贴近原版 LevelDB，适合纯 Go 项目轻量嵌入，但在高并发与极端负载下的工程优化不如 `cockroachdb/pebble`。 |
| `etcd-io/bbolt` | Go | B+Tree（mmap） | 经典 B+Tree 嵌入式 KV 存储（LMDB 风格），支持完整的 ACID 事务与极低的点查读延迟，无后台 Compaction 抖动；但在大批量随机写入场景下写放大高于 LSM-Tree。 |

## 6. 项目健康度

根据仓库元数据与 `README.md` 说明，LevelDB 目前处于**极有限维护状态（Very Limited Maintenance）**：
- **社区影响力**：GitHub 上拥有 39,632 Stars 与 8,250 Forks，最新版本为 `1.23`，是开源存储领域最具影响力的基础库之一。
- **维护策略**：官方明确声明仅接收两类变更——修复数据丢失或内存损坏等严重 Bug 的补丁，以及因语言、标准库或操作系统更新导致 Google 内部客户端编译/运行失败的必要适配；不再接收新特性、新构建系统或非主流平台适配的 PR。
- **工程稳定性**：核心代码历经十余年大规模生产验证，API 极其稳定，单元测试与故障注入测试（`db/fault_injection_test.cc`、`db/corruption_test.cc` 等）覆盖完善，适合作为稳定基础设施使用或深度学习 LSM-Tree 源码，但不建议期待官方为其迭代新功能。
