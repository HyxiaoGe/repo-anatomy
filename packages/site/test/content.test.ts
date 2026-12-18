import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, it } from "node:test";
import {
  domainFilterPath,
  repoOwnerPath,
  repoPath,
  repoRouteParams,
} from "@repo-anatomy/schema";
import { renderSafeMarkdown } from "../src/lib/content.ts";

const SAMPLE_DUAL_LAYER_MD = [
  "# org/demo 项目透视与源码解读",
  "",
  "> 一句话简介",
  "",
  "- **主语言**：Go",
  "",
  "## 1. 它是干嘛的与走红背景",
  "",
  "这是一个用于测试双层报告拆分的示例项目说明。",
  "",
  "### 上手体感",
  "",
  "配合 `frpc -c frpc.toml` 启动客户端：",
  "",
  "```toml",
  'serverAddr = "127.0.0.1"',
  "```",
  "",
  "*原样摘自：[`conf/frpc.toml#L1-L1`](https://github.com/org/demo/blob/0123456789abcdef0123456789abcdef01234567/conf/frpc.toml#L1-L1)（`serverAddr`）*",
  "",
  "## 2. 核心工作原理",
  "",
  "```mermaid",
  "flowchart LR",
  "  A[客户端] --> B[服务端]",
  "```",
  "",
  "通过反向长连接建立控制通道与工作连接池。",
  "",
  "## 3. 真本事与适用边界",
  "",
  "### 真本事",
  "",
  "- 工作连接池命中时零握手转发，兼顾低延迟与连接复用。",
  "  *源码依据：[`server/control.go#L10-L25`](https://github.com/org/demo/blob/0123456789abcdef0123456789abcdef01234567/server/control.go#L10-L25)（`GetWorkConn`） · → 源码 Step 2 · → 亮点 1*",
  "- 部署环境仅限 Linux 与特定内核版本。",
  "  *文档依据：[`README.md#L12-L15`](https://github.com/org/demo/blob/0123456789abcdef0123456789abcdef01234567/README.md#L12-L15)（`Linux`）*",
  "",
  "### 局限与不适用边界",
  "",
  "- 在高丢包弱网下单一 TCP 多路复用可能触发队头阻塞。",
  "  *依据：经验判断*",
  "",
  "## 4. 同类项目怎么选",
  "",
  "| 方案 | 定位 | 适用场景 |",
  "| :--- | :--- | :--- |",
  "| `org/demo` | 通用反向代理 | 自托管公网中转 |",
  "",
  "---",
  "",
  "> **以下为源码深度解读部分**：基于本次实际精读 **4 个仓库文件（共 620 行内容）** 生成，所有源码定位均锁定于 commit `0123456`。",
  "",
  "## 5. 源码级架构与模块映射",
  "",
  "服务端入口见 [`server/service.go#L1-L20`](https://github.com/org/demo/blob/0123456789abcdef0123456789abcdef01234567/server/service.go#L1-L20)。",
  "",
  "## 6. 源码阅读路线",
  "",
  "### Step 1：服务端监听初始化",
  "",
  "初始化主监听器与多路复用器。",
  "",
  "**源码定位**：[`server/service.go#L1-L20`](https://github.com/org/demo/blob/0123456789abcdef0123456789abcdef01234567/server/service.go#L1-L20)（`NewService`）",
  "",
  "### Step 2：工作连接池调度",
  "",
  "从连接池获取空闲连接或下发回连指令。",
  "",
  "**源码定位**：[`server/control.go#L10-L25`](https://github.com/org/demo/blob/0123456789abcdef0123456789abcdef01234567/server/control.go#L10-L25)（`GetWorkConn`）",
  "",
  "## 7. 3 个值得借鉴的工程亮点",
  "",
  "### 亮点 1：无死锁代际替换屏障",
  "",
  "通过两段式锁序与交接通道保证旧会话优雅退出。",
  "",
  "**源码定位**：[`server/control.go#L30-L55`](https://github.com/org/demo/blob/0123456789abcdef0123456789abcdef01234567/server/control.go#L30-L55)（`lockCurrentRun`）",
].join("\n");

const SAMPLE_LEGACY_SINGLE_LAYER_MD = [
  "# org/legacy 源码导读",
  "",
  "> 传统单层导读格式示例",
  "",
  "## 1. 一句话定位与走红背景",
  "",
  "用于测试旧版单层导读向后兼容渲染。",
  "",
  "## 2. 核心架构图",
  "",
  "核心入口见 [`src/main.go#L1-L15`](https://github.com/org/legacy/blob/0123456789abcdef0123456789abcdef01234567/src/main.go#L1-L15)。",
  "",
  "## 3. 源码阅读路线",
  "",
  "### Step 1：主流程入口",
  "",
  "**源码定位**：[`src/main.go#L1-L15`](https://github.com/org/legacy/blob/0123456789abcdef0123456789abcdef01234567/src/main.go#L1-L15)（`main`）",
].join("\n");

describe("site renderSafeMarkdown dual-layer & legacy support", () => {
  it("keeps legacy single-layer reports intact with dualLayer undefined", async () => {
    const rendered = await renderSafeMarkdown(SAMPLE_LEGACY_SINGLE_LAYER_MD);

    assert.equal(rendered.dualLayer, undefined);
    assert.equal(rendered.citations, 2);
    assert.equal(rendered.toc.length, 4);
    assert.ok(rendered.toc.every((t) => t.layer === undefined));
  });

  it("parses published dual-layer report in content/repos/fatedier__frp cleanly", async () => {
    const frpPath = resolve(
      import.meta.dirname,
      "../../../content/repos/fatedier__frp/report.md",
    );
    const rendered = await renderSafeMarkdown(readFileSync(frpPath, "utf8"));
    assert.ok(rendered.dualLayer);
    assert.ok(rendered.dualLayer.tourStepCount >= 4);
    assert.equal(rendered.dualLayer.gemCount, 3);
  });

  it("splits dual-layer reports, folds verdict evidence into <details>, and wires cross-layer jump links", async () => {
    const rendered = await renderSafeMarkdown(SAMPLE_DUAL_LAYER_MD);
    assert.ok(rendered.dualLayer, "expected dualLayer payload");

    const { dualLayer, toc } = rendered;
    assert.equal(dualLayer.overviewCitations, 3);
    assert.equal(dualLayer.codeCitations, 4);
    assert.equal(rendered.citations, 7);
    assert.equal(dualLayer.tourStepCount, 2);
    assert.equal(dualLayer.gemCount, 1);

    // TOC entries carry layer tags matching their respective tab
    const overviewToc = toc.filter((t) => t.layer === "overview");
    const codeToc = toc.filter((t) => t.layer === "code");
    assert.ok(overviewToc.length >= 4);
    assert.ok(codeToc.length >= 5);
    assert.equal(overviewToc[0]?.id, "sec-1");
    assert.equal(codeToc[0]?.id, "sec-5");

    // Overview HTML contains folded <details> for source & docs basis, general badge, and clickable jump links
    assert.match(dualLayer.overviewHtml, /<details class="verdict-evidence">/);
    assert.match(
      dualLayer.overviewHtml,
      /<summary class="verdict-badge verdict-badge-source">源码依据<\/summary>/,
    );
    assert.match(
      dualLayer.overviewHtml,
      /<summary class="verdict-badge verdict-badge-docs">文档依据<\/summary>/,
    );
    assert.match(
      dualLayer.overviewHtml,
      /<span class="verdict-badge verdict-badge-general">经验判断<\/span>/,
    );
    // Step 2 is under h2 #6 -> id="sec-6-2"; Gem 1 is under h2 #7 -> id="sec-7-1"
    assert.match(
      dualLayer.overviewHtml,
      /<a href="#sec-6-2" class="verdict-jump" data-jump-layer="code">→ 源码 Step 2<\/a>/,
    );
    assert.match(
      dualLayer.overviewHtml,
      /<a href="#sec-7-1" class="verdict-jump" data-jump-layer="code">→ 亮点 1<\/a>/,
    );
    assert.doesNotMatch(dualLayer.overviewHtml, /以下为源码深度解读部分/);

    // Code HTML contains the programmatic read-stats banner and target step/gem headings
    assert.match(dualLayer.codeHtml, /以下为源码深度解读部分/);
    assert.match(dualLayer.codeHtml, /id="sec-6-2"/);
    assert.match(dualLayer.codeHtml, /id="sec-7-1"/);
  });

  it("links verified competitor/own `owner/repo` spans to GitHub, adds 本站导读 pill when indexed, and ignores file paths", async () => {
    const md = [
      "# deepseek-ai/DeepSeek-V3 项目透视与源码解读",
      "",
      "## 4. 同类项目怎么选",
      "",
      "| 项目 | 说明 |",
      "| :--- | :--- |",
      "| **`sgl-project/sglang`** | 高吞吐推理框架 |",
      "| `BurntSushi/ripgrep` | 本站已收录项目 |",
      "",
      "- 直接阅读 `deepseek-ai/DeepSeek-V3` 的 `inference/model.py` 或 `packages/core` 目录。",
      "- 生产部署优先使用 `sgl-project/sglang` 或 `BurntSushi/ripgrep`。",
    ].join("\n");

    const rendered = await renderSafeMarkdown(md, {
      ownRepo: "deepseek-ai/DeepSeek-V3",
      competitors: ["sgl-project/sglang", "BurntSushi/ripgrep"],
      publishedRepos: new Set(["deepseek-ai/deepseek-v3", "burntsushi/ripgrep"]),
    });

    // External competitor -> GitHub link in new tab, no internal guide pill
    assert.match(
      rendered.html,
      /<a href="https:\/\/github\.com\/sgl-project\/sglang" class="repo-ref" target="_blank" rel="noopener noreferrer"><code>sgl-project\/sglang<\/code><\/a>/,
    );
    assert.doesNotMatch(rendered.html, /\/repos\/sgl-project\/sglang\//);

    // Indexed competitor -> GitHub link + adjacent lowercase canonical 本站导读 → pill
    assert.match(
      rendered.html,
      /<a href="https:\/\/github\.com\/BurntSushi\/ripgrep" class="repo-ref" target="_blank" rel="noopener noreferrer"><code>BurntSushi\/ripgrep<\/code><\/a><a href="\/repos\/burntsushi\/ripgrep\/" class="repo-guide-pill" title="查看本站 BurntSushi\/ripgrep 导读">本站导读 →<\/a>/,
    );

    // Current repo itself -> GitHub link, but NO self-referential 本站导读 → pill
    assert.match(
      rendered.html,
      /<a href="https:\/\/github\.com\/deepseek-ai\/DeepSeek-V3" class="repo-ref" target="_blank" rel="noopener noreferrer"><code>deepseek-ai\/DeepSeek-V3<\/code><\/a>/,
    );
    assert.doesNotMatch(rendered.html, /\/repos\/deepseek-ai\/deepseek-v3\//);

    // Two-segment file/dir paths NOT in allowlist remain plain <code> elements
    assert.match(rendered.html, / 的 <code>inference\/model\.py<\/code> 或 <code>packages\/core<\/code> 目录/);
    assert.equal(rendered.citations, 0);
  });

  it("normalizes canonical URL helpers to lowercase while keeping domain filter query clean", () => {
    assert.deepEqual(repoRouteParams("FiloSottile/age"), { owner: "filosottile", repo: "age" });
    assert.equal(repoPath("deepseek-ai/DeepSeek-V3"), "/repos/deepseek-ai/deepseek-v3/");
    assert.equal(repoOwnerPath("BurntSushi/ripgrep"), "/repos/burntsushi/");
    assert.equal(repoOwnerPath("BurntSushi"), "/repos/burntsushi/");
    assert.equal(domainFilterPath("networking"), "/?domain=networking");
  });
});
