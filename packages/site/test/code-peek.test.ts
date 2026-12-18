import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { highlightSourceLines } from "../src/lib/code-highlight.ts";
import { renderSafeMarkdown } from "../src/lib/content.ts";
import {
  MAX_PREVIEW_LINES,
  parseAndValidateCodeQuery,
  sliceSourceLines,
  type RepoCommitAllowlist,
} from "../worker/code-api.ts";

const ALLOWLIST: RepoCommitAllowlist = {
  "fastapi/fastapi": {
    ownerRepo: "fastapi/fastapi",
    sha: "be154114d8e42cb8700f6da5e674581ee45acca0",
  },
  "deepseek-ai/deepseek-v3": {
    ownerRepo: "deepseek-ai/DeepSeek-V3",
    sha: "9b4e9788e4a3a731f7567338ed15d3ec549ce03b",
  },
};

describe("/api/code Worker validation & slicing", () => {
  it("accepts published (owner/repo, sha) case-insensitively and preserves canonical casing + framework route chars", () => {
    const params = new URLSearchParams({
      repo: "DeepSeek-AI/deepseek-v3",
      sha: "9B4E9788E4A3A731F7567338ED15D3EC549CE03B",
      path: "app/(auth)/[id]/page.tsx",
      start: "10",
      end: "25",
    });
    const res = parseAndValidateCodeQuery(params, ALLOWLIST);
    assert.equal(res.ok, true);
    if (!res.ok) return;
    assert.equal(res.query.ownerRepo, "deepseek-ai/DeepSeek-V3");
    assert.equal(res.query.sha, "9b4e9788e4a3a731f7567338ed15d3ec549ce03b");
    assert.equal(res.query.path, "app/(auth)/[id]/page.tsx");
    assert.equal(res.query.encodedPath, "app/(auth)/%5Bid%5D/page.tsx");
    assert.equal(res.query.startLine, 10);
    assert.equal(res.query.clampedEndLine, 25);
  });

  it("blocks unlisted repos, mismatched commit SHAs, and path traversal to prevent open-proxy abuse", () => {
    // Unlisted / private repo attempt
    const unlisted = parseAndValidateCodeQuery(
      new URLSearchParams({
        repo: "HyxiaoGe/private-repo",
        sha: "be154114d8e42cb8700f6da5e674581ee45acca0",
        path: ".env",
        start: "1",
        end: "10",
      }),
      ALLOWLIST,
    );
    assert.equal(unlisted.ok, false);
    if (!unlisted.ok) assert.equal(unlisted.status, 403);

    // Arbitrary SHA on an allowed repo
    const wrongSha = parseAndValidateCodeQuery(
      new URLSearchParams({
        repo: "fastapi/fastapi",
        sha: "0000000000000000000000000000000000000000",
        path: "fastapi/routing.py",
        start: "1",
        end: "10",
      }),
      ALLOWLIST,
    );
    assert.equal(wrongSha.ok, false);
    if (!wrongSha.ok) assert.equal(wrongSha.status, 403);

    // Path traversal / unsafe path attempts
    for (const badPath of ["../secret.txt", "a/../../b", "/etc/passwd", "a//b.py", "a\\b.py", "a?x=1"]) {
      const bad = parseAndValidateCodeQuery(
        new URLSearchParams({
          repo: "fastapi/fastapi",
          sha: "be154114d8e42cb8700f6da5e674581ee45acca0",
          path: badPath,
          start: "1",
          end: "5",
        }),
        ALLOWLIST,
      );
      assert.equal(bad.ok, false, `expected path '${badPath}' to fail`);
      if (!bad.ok) assert.equal(bad.status, 400);
    }
  });

  it("clamps oversized line windows to MAX_PREVIEW_LINES and numbers CRLF/LF lines identically to GitHub", () => {
    const params = new URLSearchParams({
      repo: "fastapi/fastapi",
      sha: "be154114d8e42cb8700f6da5e674581ee45acca0",
      path: "fastapi/routing.py",
      start: "10",
      end: "900",
    });
    const res = parseAndValidateCodeQuery(params, ALLOWLIST);
    assert.equal(res.ok, true);
    if (!res.ok) return;
    assert.equal(res.query.clampedEndLine, 10 + MAX_PREVIEW_LINES - 1);

    const rawCrlf = Array.from({ length: 400 }, (_, i) => `line ${i + 1}`).join("\r\n") + "\r\n";
    const sliced = sliceSourceLines(
      rawCrlf,
      res.query.startLine,
      res.query.clampedEndLine,
      res.query.requestedEndLine,
    );
    assert.ok(!("error" in sliced));
    assert.equal(sliced.totalLines, 400);
    assert.equal(sliced.startLine, 10);
    assert.equal(sliced.endLine, 259);
    assert.equal(sliced.truncated, true);
    assert.equal(sliced.lines.length, MAX_PREVIEW_LINES);
    assert.equal(sliced.lines[0], "line 10");
    assert.equal(sliced.lines[sliced.lines.length - 1], "line 259");
  });
});

describe("lazy syntax highlighter & citation data-symbol annotation", () => {
  it("highlights multi-line comments with balanced per-line spans and escapes raw HTML in source code", () => {
    const lines = [
      "/* start multi-line comment",
      '   still inside comment <img src=x onerror="alert(1)">',
      "   end comment */",
      'func Hello() string { return "<script>evil()</script>" }',
    ];
    const htmlLines = highlightSourceLines(lines, "server/service.go");
    assert.equal(htmlLines.length, 4);

    // Every individual line must have balanced <span> and </span> tags, and zero unescaped <img or <script
    for (const lineHtml of htmlLines) {
      const opens = (lineHtml.match(/<span\b[^>]*>/g) ?? []).length;
      const closes = (lineHtml.match(/<\/span>/g) ?? []).length;
      assert.equal(opens, closes, `unbalanced spans in line: ${lineHtml}`);
      assert.doesNotMatch(lineHtml, /<img\b|<script\b/i);
    }
    assert.match(htmlLines[1], /token comment/);
    assert.match(htmlLines[3], /token keyword/);
  });

  it("annotates data-symbol on citations in both Overview folded evidence and Code Deep Dive sections", async () => {
    const md = [
      "# org/demo 项目透视与源码解读",
      "",
      "## 3. 真本事与适用边界",
      "",
      "### 真本事",
      "",
      "- 连接池零等待转发。",
      "  *源码依据：[`server/control.go#L10-L25`](https://github.com/org/demo/blob/0123456789abcdef0123456789abcdef01234567/server/control.go#L10-L25)（`GetWorkConn`） · → 源码 Step 1*",
      "",
      "---",
      "",
      "> **以下为源码深度解读部分**：基于本次实际精读 **1 个仓库文件（共 50 行内容）** 生成。",
      "",
      "## 6. 源码阅读路线",
      "",
      "### Step 1：连接池获取",
      "",
      "先看 [`server/control.go#L1-L5`](https://github.com/org/demo/blob/0123456789abcdef0123456789abcdef01234567/server/control.go#L1-L5) 的结构定义。",
      "",
      "**源码定位**：[`server/control.go#L10-L25`](https://github.com/org/demo/blob/0123456789abcdef0123456789abcdef01234567/server/control.go#L10-L25)（`GetWorkConn`）",
    ].join("\n");

    const rendered = await renderSafeMarkdown(md);
    assert.ok(rendered.dualLayer);
    assert.match(rendered.dualLayer.overviewHtml, /class="cite" data-symbol="GetWorkConn"/);
    assert.match(rendered.dualLayer.codeHtml, /class="cite" data-symbol="GetWorkConn"/);
  });
});
