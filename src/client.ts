/**
 * OutX API client: shared HTTP wrapper with auth, error handling, and async task polling.
 * Every failure is thrown as a ToolError (src/errors.ts), so tools answer in one shape.
 */

import { ToolError, fromHttp } from "./errors.js";
import { UNTRUSTED } from "./tools/define.js";

/** The name and version an MCP client sends in its initialize handshake. */
export type ClientInfo = { name?: string; version?: string } | undefined;

/**
 * How the connector names itself to the API: outx-mcp-server/<version>
 * (<client name>/<client version>). The client part comes from the agent's
 * initialize handshake, so it is outside text: anything that is not a plain
 * printable character is replaced, because a newline or a non-ASCII letter in
 * a header value makes fetch throw and would fail every call.
 */
export function userAgent(version: string, client: ClientInfo): string {
  const clean = (s: string | undefined) =>
    (s || "unknown").replace(/[^A-Za-z0-9 ._@+-]/g, "_").slice(0, 100) || "unknown";
  return `outx-mcp-server/${version} (${clean(client?.name)}/${clean(client?.version)})`;
}

type NextStep = { action?: unknown; description?: unknown; url?: unknown };

/**
 * The API's 403 for a missing Chrome extension carries code
 * "extension_required", a message and next_steps. Turn it into an
 * extension_needed error whose fix lists the steps the agent can pass on,
 * instead of a bare refusal.
 */
export function extensionNeeded(body: {
  message?: unknown;
  error?: unknown;
  next_steps?: unknown;
}): ToolError {
  const message =
    typeof body.message === "string" && body.message
      ? body.message
      : typeof body.error === "string"
        ? body.error
        : "This needs the OutX Chrome extension.";
  const steps = Array.isArray(body.next_steps) ? (body.next_steps as NextStep[]) : [];
  const lines = steps.map((step, i) => {
    const parts = [
      typeof step.description === "string" ? step.description : "",
      typeof step.action === "string" ? `(${step.action})` : "",
      typeof step.url === "string" ? step.url : "",
    ].filter(Boolean);
    return `${i + 1}. ${parts.join(" ")}`;
  });
  const fix = [
    ...(lines.length ? ["What the person can do:", ...lines] : []),
    "Tell the person this and wait for them. Calling the tool again will fail the same way until one of these is done.",
  ].join("\n");
  return new ToolError("extension_needed", `Extension required: ${message}`, fix);
}

/** One API call's longest wait, the same as the hosted server, so a stalled request cannot hang a tool. */
const API_TIMEOUT_MS = 30_000;

/** What a LinkedIn tool answers when its task is still running after the wait. */
export type PendingTask = { status: "pending"; api_agent_task_id: string; message: string };

export class OutxClient {
  private baseUrl = "https://api.outx.ai";
  private apiKey: string;
  private version: string;
  private clientInfo: () => ClientInfo;
  private pollBudgetMs: number;
  private pollEveryMs: number;

  constructor(
    apiKey: string,
    options: {
      version?: string;
      clientInfo?: () => ClientInfo;
      /** How long a LinkedIn tool waits for its task before handing back the task id. */
      pollBudgetMs?: number;
      pollEveryMs?: number;
    } = {}
  ) {
    this.apiKey = apiKey;
    this.version = options.version || "unknown";
    this.clientInfo = options.clientInfo || (() => undefined);
    this.pollBudgetMs = options.pollBudgetMs ?? 25_000;
    this.pollEveryMs = options.pollEveryMs ?? 5_000;
  }

  private headers(): Record<string, string> {
    // x-outx-client repeats the User-Agent in case a proxy rewrites it.
    const agent = userAgent(this.version, this.clientInfo());
    return {
      "x-api-key": this.apiKey,
      "Content-Type": "application/json",
      "User-Agent": agent,
      "x-outx-client": agent,
    };
  }

  private async handleResponse(res: Response): Promise<unknown> {
    if (!res.ok) {
      // Read the body once. A proxy or gateway failure answers with HTML or
      // nothing at all, and calling .json() and then .text() on the same
      // response throws "body already used", which swallowed the real reason
      // and left the agent with a bare status.
      const trimmed = (await res.text().catch(() => "")).trim();

      let parsed: {
        error?: unknown;
        message?: unknown;
        code?: unknown;
        next_steps?: unknown;
      } | null = null;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        parsed = null;
      }

      if (parsed && parsed.code === "extension_required") {
        throw extensionNeeded(parsed);
      }

      // The API's own errors are {"error": "..."}. Pass that string through
      // untouched: it names the allowed values for a rejected parameter.
      const apiMessage =
        parsed && typeof parsed.error === "string" && parsed.error
          ? parsed.error
          : parsed && typeof parsed.message === "string" && parsed.message
            ? parsed.message
            : "";

      // Anything else (an HTML gateway page, an empty body) keeps its status
      // and its raw text rather than being reported as a bare HTTP number.
      throw fromHttp(
        res.status,
        apiMessage ||
          (trimmed ? `HTTP ${res.status}: ${trimmed.slice(0, 500)}` : `HTTP ${res.status}`)
      );
    }
    return res.json();
  }

  /** Every API call ends within API_TIMEOUT_MS, or within timeoutMs when the status poll has less time left. */
  private send(url: string, init: RequestInit, timeoutMs = API_TIMEOUT_MS): Promise<Response> {
    return fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  }

  async get(path: string, params?: Record<string, string>, timeoutMs = API_TIMEOUT_MS): Promise<unknown> {
    const url = new URL(`${this.baseUrl}${path}`);
    if (params) {
      for (const [k, v] of Object.entries(params)) {
        if (v !== undefined && v !== "") url.searchParams.set(k, v);
      }
    }
    return this.handleResponse(await this.send(url.toString(), { headers: this.headers() }, timeoutMs));
  }

  async post(path: string, body: unknown): Promise<unknown> {
    const res = await this.send(`${this.baseUrl}${path}`, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify(body),
    });
    return this.handleResponse(res);
  }

  async put(path: string, body: unknown): Promise<unknown> {
    const res = await this.send(`${this.baseUrl}${path}`, {
      method: "PUT",
      headers: this.headers(),
      body: JSON.stringify(body),
    });
    return this.handleResponse(res);
  }

  async delete(path: string, body: unknown): Promise<unknown> {
    const res = await this.send(`${this.baseUrl}${path}`, {
      method: "DELETE",
      headers: this.headers(),
      body: JSON.stringify(body),
    });
    return this.handleResponse(res);
  }

  /**
   * Poll an async LinkedIn task. Returns task_output when it completes and
   * throws when it fails. When it is still pending after the wait (25 seconds
   * by default), it hands back the task id and what to do next instead of
   * waiting longer, the same as the hosted server.
   *
   * Statuses are pending, completed and failed. A failed task carries the
   * reason in `error` and says in `retryable` whether reissuing it is safe.
   * The budget runs from startedAt: a tool that created the task passes the
   * time it started, so creating and waiting together stay inside it.
   */
  async pollTask(taskId: string, startedAt = Date.now()): Promise<unknown> {
    const deadline = startedAt + this.pollBudgetMs;
    for (;;) {
      const left = deadline - Date.now();
      if (left <= 0) break;
      let result: {
        data?: {
          status?: string;
          error?: string | null;
          retryable?: boolean;
          task_output?: unknown;
        };
      };
      try {
        // Each status check ends when the wait does, so a hung call cannot
        // hold the tool past it.
        result = (await this.get(
          "/linkedin-agent/get-task-status",
          { api_agent_task_id: taskId },
          Math.min(API_TIMEOUT_MS, left)
        )) as typeof result;
      } catch (e) {
        // A task id the API does not know will not appear by asking again.
        if (e instanceof ToolError && e.code === "not_found") {
          throw new ToolError(
            "not_found",
            e.message,
            "Check task_id: pass the api_agent_task_id from the LinkedIn tool's pending answer."
          );
        }
        // A refusal (no extension, no access, a bad id) will not pass by asking
        // again either. The task may already be queued, so the answer keeps its
        // id and, for a missing extension, the steps to restore it.
        if (e instanceof ToolError && (e.code === "extension_needed" || e.code === "not_allowed" || e.code === "bad_input")) {
          throw new ToolError(
            e.code,
            `${e.message} The task's api_agent_task_id is ${taskId}.`,
            `${e.fix}\nThen pass api_agent_task_id ${taskId} to linkedin_task_status as task_id. Do not call the original tool again: the task may already be queued.`
          );
        }
        // The task exists even when a status check fails. Hand back its id, so
        // the agent asks again instead of sending the LinkedIn action twice.
        return this.pending(taskId, "The status check failed for a moment.");
      }
      // An answer with no status says nothing about the task: ask again later.
      if (!result?.data?.status) return this.pending(taskId, "The status check gave no status.");

      const { status, error, retryable, task_output } = result.data;

      // A task can finish with no output; the agent still needs to hear it finished.
      if (status === "completed") return task_output ?? { status: "completed" };
      if (status === "failed") {
        // `error` is where the reason lives. task_output is the fallback for a
        // task that failed before the column existed.
        const reason =
          error ||
          (task_output
            ? JSON.stringify(task_output)
            : "no reason reported by the extension");
        // LinkedIn's own limit code, such as the weekly invitation limit. The
        // hosted server maps it the same way.
        if (/FUSE_LIMIT_EXCEEDED/.test(reason)) {
          throw new ToolError(
            "rate_limited",
            `Task ${taskId} failed: LinkedIn refused it with FUSE_LIMIT_EXCEEDED, its code for a usage limit such as the weekly invitation limit. ${UNTRUSTED} Reason: ${reason}`,
            "A LinkedIn limit is reached, such as the weekly invitation limit; try again next week. Tell the person, and do not call again now."
          );
        }
        // An older API build does not send `retryable` at all; that is not a
        // yes. The reason comes from the extension and can quote LinkedIn text.
        throw new ToolError(
          "upstream_error",
          `Task ${taskId} failed. ${UNTRUSTED} Reason: ${reason}`,
          retryable === true
            ? "This task only reads from LinkedIn, so calling the original tool again is safe."
            : retryable === false
              ? "This task acts on LinkedIn and may have run before it stopped reporting. Check LinkedIn before trying again."
              : "The API did not say whether retrying is safe; check before calling again.",
          retryable === true
        );
      }

      if (Date.now() + this.pollEveryMs > deadline) break;
      await new Promise((r) => setTimeout(r, this.pollEveryMs));
    }
    return this.pending(
      taskId,
      `Still running after ${Math.round(this.pollBudgetMs / 1000)} seconds.`
    );
  }

  private pending(taskId: string, why: string): PendingTask {
    return {
      status: "pending",
      api_agent_task_id: taskId,
      message:
        `${why} ` +
        "Pass this api_agent_task_id to linkedin_task_status as task_id. It waits up to 25 seconds per call. " +
        "If it is still pending after a few calls, tell the person it is still running. " +
        "Do not call the original tool again: that creates a second task and uses another daily LinkedIn slot.",
    };
  }
}
