export interface ParsedCitation {
  repo: string;
  sha: string;
  path: string;
  startLine: number;
  endLine: number;
  symbol?: string;
  githubUrl: string;
}

export interface CodeSnippetPayload {
  repo: string;
  sha: string;
  path: string;
  startLine: number;
  endLine: number;
  totalLines: number;
  truncated: boolean;
  lines: string[];
}

type HighlighterFn = (lines: readonly string[], filePath: string) => string[];

const GITHUB_BLOB_RE =
  /^https:\/\/github\.com\/([^/]+\/[^/]+)\/blob\/([0-9a-f]{40})\/([^#]+)#L(\d+)(?:-L(\d+))?$/i;

export function parseCitationLink(anchor: HTMLAnchorElement): ParsedCitation | null {
  const match = GITHUB_BLOB_RE.exec(anchor.href);
  if (!match) return null;
  const [, repo, sha, rawEncodedPath, startStr, endStr] = match;
  let decodedPath: string;
  try {
    decodedPath = rawEncodedPath
      .split("/")
      .map((seg) => decodeURIComponent(seg))
      .join("/");
  } catch {
    decodedPath = rawEncodedPath;
  }
  const startLine = Number(startStr);
  const endLine = Number(endStr ?? startStr);
  if (!Number.isSafeInteger(startLine) || !Number.isSafeInteger(endLine) || startLine < 1 || endLine < startLine) {
    return null;
  }
  const symbol = anchor.dataset.symbol?.trim() || undefined;
  return {
    repo,
    sha,
    path: decodedPath,
    startLine,
    endLine,
    symbol,
    githubUrl: anchor.href,
  };
}

function escapePlainHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

const snippetCache = new Map<string, Promise<CodeSnippetPayload>>();
let highlighterPromise: Promise<HighlighterFn | null> | null = null;

function loadHighlighter(): Promise<HighlighterFn | null> {
  highlighterPromise ??= import("./code-highlight")
    .then((mod) => mod.highlightSourceLines)
    .catch(() => null);
  return highlighterPromise;
}

async function fetchSnippetFromApi(cite: ParsedCitation): Promise<CodeSnippetPayload> {
  const params = new URLSearchParams({
    repo: cite.repo,
    sha: cite.sha,
    path: cite.path,
    start: String(cite.startLine),
    end: String(cite.endLine),
  });
  const res = await fetch(`/api/code?${params.toString()}`, {
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(7000),
  });

  const contentType = res.headers.get("content-type") ?? "";
  if (res.ok && contentType.includes("application/json")) {
    return (await res.json()) as CodeSnippetPayload;
  }

  // Local `astro dev` / `astro preview` without Wrangler does not mount the Cloudflare Worker;
  // fall back to raw.githubusercontent.com locally so local development previews still work.
  const isLocalDev =
    window.location.hostname === "localhost" || window.location.hostname === "127.0.0.1";
  if (isLocalDev && res.status === 404) {
    const encodedPath = cite.path
      .split("/")
      .map((s) => encodeURIComponent(s))
      .join("/");
    const rawRes = await fetch(
      `https://raw.githubusercontent.com/${cite.repo}/${cite.sha}/${encodedPath}`,
      { signal: AbortSignal.timeout(6000) },
    );
    if (!rawRes.ok) {
      throw new Error(`HTTP ${rawRes.status}`);
    }
    const rawText = await rawRes.text();
    const allLines = rawText.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
    if (allLines.length > 0 && allLines[allLines.length - 1] === "") allLines.pop();
    const maxEnd = Math.min(cite.endLine, cite.startLine + 249, allLines.length);
    return {
      repo: cite.repo,
      sha: cite.sha,
      path: cite.path,
      startLine: cite.startLine,
      endLine: maxEnd,
      totalLines: allLines.length,
      truncated: Math.min(cite.endLine, allLines.length) > maxEnd,
      lines: allLines.slice(cite.startLine - 1, maxEnd),
    };
  }

  throw new Error(`HTTP ${res.status}`);
}

function getCachedSnippet(cite: ParsedCitation): Promise<CodeSnippetPayload> {
  const key = `${cite.repo}@${cite.sha}:${cite.path}#${cite.startLine}-${cite.endLine}`;
  let pending = snippetCache.get(key);
  if (!pending) {
    pending = fetchSnippetFromApi(cite).catch((err) => {
      snippetCache.delete(key);
      throw err;
    });
    snippetCache.set(key, pending);
  }
  return pending;
}

interface HostInsertion {
  hostKeyEl: HTMLElement;
  insertPanel: (panel: HTMLElement) => void;
}

/**
 * Resolves where to mount the inline `.code-peek` box so block layout and HTML semantics stay valid
 * across Layer 1 folded `<details class="verdict-evidence">`, paragraphs, list items, and tables.
 */
function resolvePeekHost(anchor: HTMLAnchorElement): HostInsertion {
  const verdictDetails = anchor.closest<HTMLElement>("details.verdict-evidence");
  if (verdictDetails) {
    return {
      hostKeyEl: verdictDetails,
      insertPanel: (panel) => verdictDetails.appendChild(panel),
    };
  }

  const tableScroll = anchor.closest<HTMLElement>(".table-scroll");
  if (tableScroll) {
    return {
      hostKeyEl: tableScroll,
      insertPanel: (panel) => tableScroll.insertAdjacentElement("afterend", panel),
    };
  }

  const paragraph = anchor.closest<HTMLElement>("p");
  if (paragraph) {
    return {
      hostKeyEl: paragraph,
      insertPanel: (panel) => paragraph.insertAdjacentElement("afterend", panel),
    };
  }

  const listItem = anchor.closest<HTMLElement>("li");
  if (listItem) {
    return {
      hostKeyEl: listItem,
      insertPanel: (panel) => {
        const nestedList = listItem.querySelector(":scope > ul, :scope > ol");
        if (nestedList) listItem.insertBefore(panel, nestedList);
        else listItem.appendChild(panel);
      },
    };
  }

  return {
    hostKeyEl: anchor,
    insertPanel: (panel) => anchor.insertAdjacentElement("afterend", panel),
  };
}

interface ActivePeekState {
  panel: HTMLElement;
  anchor: HTMLAnchorElement;
  seq: number;
}

const activePeeks = new WeakMap<HTMLElement, ActivePeekState>();

function closePeekForHost(hostEl: HTMLElement): void {
  const current = activePeeks.get(hostEl);
  if (!current) return;
  current.anchor.classList.remove("is-peeking");
  current.anchor.setAttribute("aria-expanded", "false");
  current.panel.remove();
  activePeeks.delete(hostEl);
}

function buildPanelShell(cite: ParsedCitation, onClose: () => void): {
  panel: HTMLElement;
  body: HTMLElement;
  rangeEl: HTMLElement;
} {
  const panel = document.createElement("div");
  panel.className = "code-peek";
  panel.setAttribute("data-pagefind-ignore", "");

  const bar = document.createElement("div");
  bar.className = "code-peek-bar";

  const metaGroup = document.createElement("div");
  metaGroup.className = "code-peek-meta";

  const fileEl = document.createElement("code");
  fileEl.className = "code-peek-path";
  fileEl.textContent = cite.path;

  const rangeEl = document.createElement("span");
  rangeEl.className = "code-peek-range";
  rangeEl.textContent =
    cite.startLine === cite.endLine ? `L${cite.startLine}` : `L${cite.startLine}–L${cite.endLine}`;

  const shaEl = document.createElement("span");
  shaEl.className = "code-peek-sha";
  shaEl.textContent = `@${cite.sha.slice(0, 7)}`;

  metaGroup.append(fileEl, rangeEl, shaEl);

  if (cite.symbol) {
    const symWrap = document.createElement("span");
    symWrap.className = "code-peek-sym";
    symWrap.title = "当前引用定位的核心符号（已在代码中高亮标出）";
    const symCode = document.createElement("code");
    symCode.textContent = cite.symbol;
    symWrap.append("符号 ", symCode);
    metaGroup.appendChild(symWrap);
  }

  const actions = document.createElement("div");
  actions.className = "code-peek-actions";

  const ghLink = document.createElement("a");
  ghLink.className = "code-peek-gh";
  ghLink.href = cite.githubUrl;
  ghLink.target = "_blank";
  ghLink.rel = "noopener noreferrer";
  ghLink.textContent = "在 GitHub 查看完整文件 ↗";

  const closeBtn = document.createElement("button");
  closeBtn.type = "button";
  closeBtn.className = "code-peek-close";
  closeBtn.setAttribute("aria-label", "收起源码预览");
  closeBtn.textContent = "收起";
  closeBtn.addEventListener("click", onClose);

  actions.append(ghLink, closeBtn);
  bar.append(metaGroup, actions);

  const body = document.createElement("div");
  body.className = "code-peek-body";

  panel.append(bar, body);
  return { panel, body, rangeEl };
}

function renderLoading(body: HTMLElement): void {
  body.innerHTML = "";
  const status = document.createElement("div");
  status.className = "code-peek-status";
  status.textContent = "正在拉取对应 commit 源码片段…";
  body.appendChild(status);
}

function renderError(body: HTMLElement, githubUrl: string): void {
  body.innerHTML = "";
  const wrap = document.createElement("div");
  wrap.className = "code-peek-status is-error";
  const msg = document.createElement("span");
  msg.textContent = "源码片段暂时无法加载，可直接前往原仓库核对：";
  const link = document.createElement("a");
  link.href = githubUrl;
  link.target = "_blank";
  link.rel = "noopener noreferrer";
  link.textContent = "去 GitHub 打开对应行 ↗";
  wrap.append(msg, link);
  body.appendChild(wrap);
}

function renderSnippetLines(
  body: HTMLElement,
  rangeEl: HTMLElement,
  snippet: CodeSnippetPayload,
  cite: ParsedCitation,
  highlight: HighlighterFn | null,
): void {
  const rangeLabel =
    snippet.startLine === snippet.endLine
      ? `L${snippet.startLine}`
      : `L${snippet.startLine}–L${snippet.endLine}`;
  rangeEl.textContent = snippet.truncated ? `${rangeLabel}（前 ${snippet.lines.length} 行）` : rangeLabel;

  const htmlLines = highlight
    ? highlight(snippet.lines, snippet.path)
    : snippet.lines.map(escapePlainHtml);

  const table = document.createElement("div");
  table.className = "code-peek-lines";
  const gutterChars = Math.max(2, String(snippet.endLine).length);
  table.style.setProperty("--ln-w", `${gutterChars + 1.4}ch`);

  let firstHitEl: HTMLElement | null = null;
  const needle = cite.symbol;

  for (let i = 0; i < snippet.lines.length; i++) {
    const rawLine = snippet.lines[i];
    const lineNo = snippet.startLine + i;
    const isHit = Boolean(needle && rawLine.includes(needle));

    const row = document.createElement("div");
    row.className = isHit ? "code-line is-hit" : "code-line";

    const ln = document.createElement("span");
    ln.className = "code-ln";
    ln.textContent = String(lineNo);

    const src = document.createElement("span");
    src.className = "code-src";
    src.innerHTML = htmlLines[i] || " ";

    row.append(ln, src);
    table.appendChild(row);
    if (isHit && !firstHitEl) firstHitEl = row;
  }

  body.innerHTML = "";
  body.appendChild(table);

  // When a snippet exceeds the ~20-line scroll window, center the first line matching `symbol`.
  if (firstHitEl && snippet.lines.length > 16) {
    const targetScroll = firstHitEl.offsetTop - body.clientHeight / 3;
    if (targetScroll > 0) {
      body.scrollTop = targetScroll;
    }
  }
}

export function initCodePeek(): void {
  document.querySelectorAll<HTMLAnchorElement>("a.cite").forEach((a) => {
    a.setAttribute("aria-expanded", "false");
    if (!a.title) {
      a.title = "点击就地展开源码片段（⌘/Ctrl + 点击在新标签页打开 GitHub）";
    }
  });

  // Close inline peeks inside a <details class="verdict-evidence"> when the user folds it back up
  document.querySelectorAll<HTMLDetailsElement>("details.verdict-evidence").forEach((details) => {
    details.addEventListener("toggle", () => {
      if (!details.open) {
        closePeekForHost(details);
      }
    });
  });

  document.addEventListener("click", (event) => {
    if (
      event.defaultPrevented ||
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey
    ) {
      return;
    }

    const anchor = (event.target as Element | null)?.closest<HTMLAnchorElement>("a.cite");
    if (!anchor) return;
    const cite = parseCitationLink(anchor);
    if (!cite) return;

    event.preventDefault();
    const { hostKeyEl, insertPanel } = resolvePeekHost(anchor);
    const existing = activePeeks.get(hostKeyEl);

    // Clicking the currently open citation toggles it closed
    if (existing && existing.anchor === anchor) {
      closePeekForHost(hostKeyEl);
      return;
    }

    if (existing) {
      existing.anchor.classList.remove("is-peeking");
      existing.anchor.setAttribute("aria-expanded", "false");
      existing.panel.remove();
    }

    const { panel, body, rangeEl } = buildPanelShell(cite, () => closePeekForHost(hostKeyEl));
    insertPanel(panel);
    anchor.classList.add("is-peeking");
    anchor.setAttribute("aria-expanded", "true");

    const seq = (existing?.seq ?? 0) + 1;
    activePeeks.set(hostKeyEl, { panel, anchor, seq });
    renderLoading(body);

    void Promise.all([getCachedSnippet(cite), loadHighlighter()])
      .then(([snippet, highlight]) => {
        const latest = activePeeks.get(hostKeyEl);
        if (!latest || latest.seq !== seq) return;
        renderSnippetLines(body, rangeEl, snippet, cite, highlight);
      })
      .catch(() => {
        const latest = activePeeks.get(hostKeyEl);
        if (!latest || latest.seq !== seq) return;
        renderError(body, cite.githubUrl);
      });
  });
}
