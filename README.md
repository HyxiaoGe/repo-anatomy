# repo-anatomy

> 热门开源项目源码导读 — 受代码级硬约束控制的开源项目源码分析引擎与导读图鉴。

在线阅读：https://repo-anatomy.hyxiao97.workers.dev

## Quickstart (Phase 0)

1. 要求 **Node.js ≥ 22.19** 与 **pnpm**。
2. 复制环境变量模板并填入 AI Studio 的 `GEMINI_API_KEY`（默认使用 `gemini-4-hydrogen`）：

```bash
cp .env.example .env
```

   可选：再填入 `GITHUB_TOKEN`（只需公开仓库只读权限）。不填时 GitHub API 每小时只有 60 次匿名额度，元数据获取和竞品校验容易被限流；被限流的竞品只会记为警告，不会让报告失败。

3. 安装依赖并运行安全回归单元测试（无需 API Key）：

```bash
pnpm install
pnpm typecheck
pnpm lint
pnpm test
```

4. 验证配置并对任意本地仓库跑通最小分析循环：

```bash
pnpm anatomy check
pnpm anatomy analyze /path/to/local/repo
```

## 许可证

- 代码采用 [MIT](./LICENSE) 许可证。
- `content/` 下的报告采用 [CC BY 4.0](./content/LICENSE) 许可证：可以转载、改编和商用，但要注明出处、附上原文链接，并说明是否做过修改。
- 报告中提到和链接的第三方源码，版权归原项目所有。
