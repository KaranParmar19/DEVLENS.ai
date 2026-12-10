import "./lib/error-capture";

import { consumeLastCapturedError, isAbortError } from "./lib/error-capture";
import { renderErrorPage } from "./lib/error-page";

type ServerEntry = {
  fetch: (request: Request, env: unknown, ctx: unknown) => Promise<Response> | Response;
};

type ScheduledController = {
  cron: string;
  scheduledTime: number;
};

type ExecutionContextLike = {
  waitUntil?: (promise: Promise<unknown>) => void;
};

type WorkerEnv = {
  BACKEND_HEALTH_URL?: string;
};

const DEFAULT_API_BASE = (
  import.meta.env.VITE_API_URL || "https://devlens-api-f0jm.onrender.com"
).replace(/\/+$/, "");

async function pingBackendHealth(env?: WorkerEnv): Promise<void> {
  const healthUrl = env?.BACKEND_HEALTH_URL || `${DEFAULT_API_BASE}/api/v1/health`;
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 55_000);
  try {
    const res = await fetch(healthUrl, {
      method: "GET",
      headers: { "User-Agent": "DevLens-KeepAlive-Cron/1.0" },
      signal: controller.signal,
    });
    console.log(`[cron] keep-alive ${healthUrl} -> ${res.status}`);
  } catch (err) {
    console.error(`[cron] keep-alive failed for ${healthUrl}:`, err);
  } finally {
    clearTimeout(timeoutId);
  }
}

let serverEntryPromise: Promise<ServerEntry> | undefined;

async function getServerEntry(): Promise<ServerEntry> {
  if (!serverEntryPromise) {
    serverEntryPromise = import("@tanstack/react-start/server-entry").then(
      (m) => ((m as { default?: ServerEntry }).default ?? (m as unknown as ServerEntry)),
    );
  }
  return serverEntryPromise;
}

function brandedErrorResponse(): Response {
  return new Response(renderErrorPage(), {
    status: 500,
    headers: { "content-type": "text/html; charset=utf-8" },
  });
}

function isCatastrophicSsrErrorBody(body: string, responseStatus: number): boolean {
  let payload: unknown;
  try {
    payload = JSON.parse(body);
  } catch {
    return false;
  }

  if (!payload || Array.isArray(payload) || typeof payload !== "object") {
    return false;
  }

  const fields = payload as Record<string, unknown>;
  const expectedKeys = new Set(["message", "status", "unhandled"]);
  if (!Object.keys(fields).every((key) => expectedKeys.has(key))) {
    return false;
  }

  return (
    fields.unhandled === true &&
    fields.message === "HTTPError" &&
    (fields.status === undefined || fields.status === responseStatus)
  );
}

// h3 swallows in-handler throws into a normal 500 Response with body
// {"unhandled":true,"message":"HTTPError"} — try/catch alone never fires for those.
async function normalizeCatastrophicSsrResponse(
  response: Response,
  request?: Request,
): Promise<Response> {
  if (response.status < 500) return response;

  // If the client aborted the connection, do not treat as an SSR error.
  if (request?.signal?.aborted || isAbortError(request?.signal?.reason)) {
    return response;
  }

  const contentType = response.headers.get("content-type") ?? "";
  if (!contentType.includes("application/json")) return response;

  const body = await response.clone().text();
  if (!isCatastrophicSsrErrorBody(body, response.status)) {
    return response;
  }

  const capturedError = consumeLastCapturedError();
  if (isAbortError(capturedError)) {
    return response;
  }

  console.error(capturedError ?? new Error(`h3 swallowed SSR error: ${body}`));
  return brandedErrorResponse();
}

const REPO_SLUG_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const MERMAID_FENCE_RE = /```mermaid\s*\r?\n([\s\S]*?)```/i;

async function handleGitDiagramProxy(request: Request): Promise<Response> {
  const url = new URL(request.url);
  const rawRepo = (url.searchParams.get("repo") || "")
    .trim()
    .replace(/^https?:\/\/(www\.)?github\.com\//i, "")
    .replace(/\.git$/i, "")
    .replace(/^\/+|\/+$/g, "");

  if (!REPO_SLUG_RE.test(rawRepo)) {
    return new Response(
      JSON.stringify({ found: false, source: "invalid", error: "Invalid repo slug" }),
      { status: 400, headers: { "content-type": "application/json; charset=utf-8" } },
    );
  }

  const externalUrl = `https://gitdiagram.com/${rawRepo}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5_500);
  try {
    const upstream = await fetch(`${externalUrl}.md`, {
      method: "GET",
      headers: { "User-Agent": "DevLensAI/1.0" },
      signal: controller.signal,
    });
    if (!upstream.ok) {
      return new Response(
        JSON.stringify({
          found: false,
          source: "miss",
          repo: rawRepo,
          external_url: externalUrl,
        }),
        {
          status: 200,
          headers: {
            "content-type": "application/json; charset=utf-8",
            "cache-control": "public, max-age=120",
          },
        },
      );
    }

    const md = await upstream.text();
    const match = md.match(MERMAID_FENCE_RE);
    const code = match?.[1]?.trim() || "";
    const firstLine = (code.split(/\r?\n/)[0] || "").trim().toLowerCase();
    const hasHeader = firstLine.startsWith("flowchart ") || firstLine.startsWith("graph ");
    const hasEdges = /(-->|-\.->|==>)/.test(code);

    if (!code || !hasHeader || !hasEdges) {
      return new Response(
        JSON.stringify({
          found: false,
          source: "miss",
          repo: rawRepo,
          external_url: externalUrl,
        }),
        {
          status: 200,
          headers: { "content-type": "application/json; charset=utf-8" },
        },
      );
    }

    return new Response(
      JSON.stringify({
        found: true,
        mermaid: code,
        source: "gitdiagram",
        repo: rawRepo,
        external_url: externalUrl,
      }),
      {
        status: 200,
        headers: {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "public, max-age=600",
        },
      },
    );
  } catch {
    return new Response(
      JSON.stringify({
        found: false,
        source: "miss",
        repo: rawRepo,
        external_url: externalUrl,
      }),
      {
        status: 200,
        headers: { "content-type": "application/json; charset=utf-8" },
      },
    );
  } finally {
    clearTimeout(timer);
  }
}

export default {
  async fetch(request: Request, env: unknown, ctx: unknown) {
    try {
      const reqUrl = new URL(request.url);
      if (reqUrl.pathname === "/api/gitdiagram" && request.method === "GET") {
        return await handleGitDiagramProxy(request);
      }

      const handler = await getServerEntry();
      const response = await handler.fetch(request, env, ctx);
      return await normalizeCatastrophicSsrResponse(response, request);
    } catch (error) {
      if (
        isAbortError(error) ||
        request?.signal?.aborted ||
        isAbortError(request?.signal?.reason)
      ) {
        return new Response(null, { status: 499 });
      }
      console.error(error);
      return brandedErrorResponse();
    }
  },

  async scheduled(_controller: ScheduledController, env: WorkerEnv, ctx: ExecutionContextLike) {
    const task = pingBackendHealth(env);
    if (ctx?.waitUntil) {
      ctx.waitUntil(task);
    } else {
      await task;
    }
  },
};
