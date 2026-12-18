import { ALLOWED_REPO_COMMITS } from "./allowlist.generated";
import {
  MAX_UPSTREAM_FILE_BYTES,
  parseAndValidateCodeQuery,
  sliceSourceLines,
} from "./code-api";

interface AssetFetcher {
  fetch(request: Request): Promise<Response>;
}

interface WorkerEnv {
  ASSETS: AssetFetcher;
  /** Optional GitHub PAT (`wrangler secret put GITHUB_TOKEN`) for higher upstream rate limits. */
  GITHUB_TOKEN?: string;
}

interface WorkerExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
}

interface CfRequestInit extends RequestInit {
  cf?: {
    cacheEverything?: boolean;
    cacheTtl?: number;
  };
}

interface CfCacheStorage extends CacheStorage {
  readonly default?: Cache;
}

const IMMUTABLE_CACHE_CONTROL = "public, max-age=31536000, immutable";

function jsonResponse(
  body: unknown,
  status: number,
  extraHeaders: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "X-Content-Type-Options": "nosniff",
      ...extraHeaders,
    },
  });
}

function getEdgeCache(): Cache | null {
  const storage = (globalThis as { caches?: CfCacheStorage }).caches;
  return storage?.default ?? null;
}

async function handleCodeRequest(
  request: Request,
  env: WorkerEnv,
  ctx: WorkerExecutionContext,
): Promise<Response> {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return jsonResponse({ error: "Method not allowed." }, 405, { Allow: "GET, HEAD" });
  }

  const reqUrl = new URL(request.url);
  const validated = parseAndValidateCodeQuery(reqUrl.searchParams, ALLOWED_REPO_COMMITS);
  if (!validated.ok) {
    return jsonResponse({ error: validated.error }, validated.status, {
      "Cache-Control": "no-store",
    });
  }

  const { ownerRepo, sha, path, encodedPath, startLine, requestedEndLine, clampedEndLine } =
    validated.query;

  // Deterministic edge cache key (commit SHA is immutable, so slices can be cached for 1 year).
  const cacheUrl = new URL("/api/code", reqUrl.origin);
  cacheUrl.searchParams.set("v", "1");
  cacheUrl.searchParams.set("repo", ownerRepo);
  cacheUrl.searchParams.set("sha", sha);
  cacheUrl.searchParams.set("path", path);
  cacheUrl.searchParams.set("start", String(startLine));
  cacheUrl.searchParams.set("end", String(clampedEndLine));
  cacheUrl.searchParams.set("reqEnd", String(requestedEndLine));
  const cacheKey = new Request(cacheUrl.toString(), { method: "GET" });

  const edgeCache = getEdgeCache();
  if (edgeCache) {
    const hit = await edgeCache.match(cacheKey);
    if (hit) {
      const headers = new Headers(hit.headers);
      headers.set("X-Anatomy-Cache", "HIT");
      return new Response(request.method === "HEAD" ? null : hit.body, {
        status: hit.status,
        headers,
      });
    }
  }

  const upstreamUrl = `https://raw.githubusercontent.com/${ownerRepo}/${sha}/${encodedPath}`;
  const upstreamHeaders: Record<string, string> = {
    "User-Agent": "repo-anatomy-code-peek/1.0",
    Accept: "text/plain",
  };
  if (env.GITHUB_TOKEN) {
    upstreamHeaders.Authorization = `Bearer ${env.GITHUB_TOKEN}`;
  }

  let upstreamRes: Response;
  try {
    const init: CfRequestInit = {
      headers: upstreamHeaders,
      signal: AbortSignal.timeout(8000),
      cf: {
        cacheEverything: true,
        cacheTtl: 31536000,
      },
    };
    upstreamRes = await fetch(upstreamUrl, init);
  } catch {
    return jsonResponse(
      { error: "Upstream GitHub fetch timed out or failed." },
      502,
      { "Cache-Control": "no-store" },
    );
  }

  if (upstreamRes.status === 404) {
    return jsonResponse({ error: "Source file not found at this commit." }, 404, {
      "Cache-Control": "public, max-age=300",
    });
  }
  if (!upstreamRes.ok) {
    return jsonResponse(
      { error: `Upstream GitHub returned HTTP ${upstreamRes.status}.` },
      502,
      { "Cache-Control": "no-store" },
    );
  }

  const declaredLen = Number(upstreamRes.headers.get("content-length") ?? "0");
  if (declaredLen > MAX_UPSTREAM_FILE_BYTES) {
    return jsonResponse({ error: "Source file exceeds maximum preview size." }, 413, {
      "Cache-Control": IMMUTABLE_CACHE_CONTROL,
    });
  }

  const buf = await upstreamRes.arrayBuffer();
  if (buf.byteLength > MAX_UPSTREAM_FILE_BYTES) {
    return jsonResponse({ error: "Source file exceeds maximum preview size." }, 413, {
      "Cache-Control": IMMUTABLE_CACHE_CONTROL,
    });
  }

  const rawText = new TextDecoder("utf-8", { fatal: false }).decode(buf);
  const sliced = sliceSourceLines(rawText, startLine, clampedEndLine, requestedEndLine);
  if ("error" in sliced) {
    return jsonResponse({ error: sliced.error }, sliced.status, {
      "Cache-Control": "public, max-age=300",
    });
  }

  const payload = {
    repo: ownerRepo,
    sha,
    path,
    ...sliced,
  };

  const cacheableRes = jsonResponse(payload, 200, {
    "Cache-Control": IMMUTABLE_CACHE_CONTROL,
    "X-Anatomy-Cache": "MISS",
  });

  if (edgeCache) {
    ctx.waitUntil(edgeCache.put(cacheKey, cacheableRes.clone()));
  }

  if (request.method === "HEAD") {
    return new Response(null, { status: 200, headers: cacheableRes.headers });
  }
  return cacheableRes;
}

export default {
  async fetch(request: Request, env: WorkerEnv, ctx: WorkerExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/api/code" || url.pathname === "/api/code/") {
      return handleCodeRequest(request, env, ctx);
    }
    if (url.pathname.startsWith("/api/")) {
      return jsonResponse({ error: "Not found." }, 404, { "Cache-Control": "no-store" });
    }
    return env.ASSETS.fetch(request);
  },
};
