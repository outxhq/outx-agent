/**
 * The one error shape every tool answers with:
 *   { "error": { "code", "message", "fix", "retryable" } }
 * A tool throws ToolError; the tool wrapper turns it, or any other thrown
 * error, into this shape, so an agent reads every failure the same way.
 * The hosted server at mcp.outx.ai answers with the same shape and codes.
 */

export type ErrorCode =
  | "not_found"
  | "plan_limit"
  | "extension_needed"
  | "bad_input"
  | "rate_limited"
  | "not_allowed"
  | "upstream_error";

export class ToolError extends Error {
  code: ErrorCode;
  fix: string;
  retryable: boolean;
  constructor(code: ErrorCode, message: string, fix: string, retryable = false) {
    super(message);
    this.code = code;
    this.fix = fix;
    this.retryable = retryable;
  }
}

export function badInput(message: string, fix: string): ToolError {
  return new ToolError("bad_input", message, fix);
}

/** An API answer that was not 2xx, as a ToolError with a code the agent can act on. */
export function fromHttp(status: number, message: string): ToolError {
  if (status === 404) {
    return new ToolError("not_found", message, "Check the id. Call watchlist_list or post_list to get a current one.");
  }
  if (status === 402) {
    return new ToolError(
      "plan_limit",
      message,
      "Tell the person their plan limit was reached. Call account_get to see the limits; a higher plan or a smaller request fixes it. Calling again will fail the same way."
    );
  }
  if (status === 429) {
    return new ToolError("rate_limited", message, "Wait a minute, then call again.", true);
  }
  if (status === 401 || status === 403) {
    return new ToolError(
      "not_allowed",
      message,
      "This API key may not do this. Tell the person; calling again will fail the same way."
    );
  }
  if (status >= 500) {
    return new ToolError("upstream_error", message, "Call again in a moment. If it keeps failing, tell the person.", true);
  }
  return new ToolError("bad_input", message, "Read the message, correct the inputs and call again.");
}

/**
 * Any thrown value as a tool result in the one error shape. An unexpected
 * failure, or a server error (5xx) from the API, is retryable only when
 * safeToRetry: a tool that writes may have done so before the API failed.
 */
export function errorResult(error: unknown, safeToRetry = true): {
  content: Array<{ type: "text"; text: string }>;
  isError: true;
} {
  const e =
    error instanceof ToolError
      ? !safeToRetry && error.code === "upstream_error" && error.retryable
        ? new ToolError(
            "upstream_error",
            error.message,
            "Tell the person. This may have run before it failed. Check with linkedin_task_status or the list before calling again.",
            false
          )
        : error
      : new ToolError(
          "upstream_error",
          error instanceof Error && error.message ? error.message : String(error),
          safeToRetry
            ? "Call again in a moment. If it keeps failing, tell the person."
            : "Tell the person. This may have run before it failed, so check before calling again.",
          safeToRetry
        );
  const body = { error: { code: e.code, message: e.message, fix: e.fix, retryable: e.retryable } };
  return { content: [{ type: "text", text: JSON.stringify(body, null, 2) }], isError: true };
}
