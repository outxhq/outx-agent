import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { OutxClient, userAgent } from "../src/client.js";
import { ToolError, errorResult } from "../src/errors.js";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

/** Replace fetch with one that records the request and answers with `reply`. */
function stubFetch(reply: () => Response) {
  const calls: Array<{ url: string; headers: Record<string, string> }> = [];
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    calls.push({ url: String(url), headers: (init?.headers ?? {}) as Record<string, string> });
    return reply();
  }) as typeof fetch;
  return calls;
}

const ok = () => new Response(JSON.stringify({ data: [] }), { status: 200 });

test("every call names the connector and the agent from the handshake", async () => {
  const calls = stubFetch(ok);
  const client = new OutxClient("key", {
    version: "1.2.3",
    clientInfo: () => ({ name: "claude-code", version: "2.1.0" }),
  });
  await client.get("/api-team");
  await client.post("/api-like", {});
  for (const call of calls) {
    assert.equal(call.headers["User-Agent"], "outx-mcp-server/1.2.3 (claude-code/2.1.0)");
    assert.equal(call.headers["x-outx-client"], "outx-mcp-server/1.2.3 (claude-code/2.1.0)");
    assert.equal(call.headers["x-api-key"], "key");
  }
});

test("an agent that sent no client info is named unknown", async () => {
  const calls = stubFetch(ok);
  await new OutxClient("key", { version: "1.2.3" }).get("/api-team");
  assert.equal(calls[0].headers["User-Agent"], "outx-mcp-server/1.2.3 (unknown/unknown)");
});

test("a client name with a newline or non-ASCII letters cannot break the header", () => {
  const agent = userAgent("1.0.0", { name: "evil\r\nx-api-key: stolen", version: "1.ü" });
  assert.equal(agent, "outx-mcp-server/1.0.0 (evil__x-api-key_ stolen/1._)");
  // fetch throws on an invalid header value; this must not.
  assert.doesNotThrow(() => new Headers({ "User-Agent": agent }));
});

test("the extension_required 403 tells the agent what to do, with every next step", async () => {
  stubFetch(
    () =>
      new Response(
        JSON.stringify({
          error: "Plugin installation required: Please install the OutX browser extension.",
          code: "extension_required",
          message:
            "On the free plan, this endpoint needs the OutX Chrome extension active on a team account in the last 48 hours.",
          next_steps: [
            {
              action: "install_extension",
              description: "Install the OutX Chrome extension on a team member's browser and keep it running.",
              url: "https://chromewebstore.google.com/detail/outxai-track-linkedin-pos/epnimaeheelhgeelbppbfkjegklflakj",
            },
            {
              action: "start_trial",
              description: "Start a paid trial or renew a paid plan.",
              url: "https://www.outx.ai/pricing",
            },
          ],
        }),
        { status: 403 }
      )
  );
  const client = new OutxClient("key", { version: "1.2.3" });
  await assert.rejects(client.get("/api-posts", { watchlist_id: "w1" }), (err: unknown) => {
    assert.ok(err instanceof ToolError);
    assert.equal(err.code, "extension_needed");
    assert.equal(err.retryable, false);
    assert.match(err.message, /^Extension required: On the free plan, this endpoint needs the OutX Chrome extension/);
    assert.match(err.fix, /1\. Install the OutX Chrome extension .* \(install_extension\) https:\/\/chromewebstore\.google\.com\//);
    assert.match(err.fix, /2\. Start a paid trial or renew a paid plan\. \(start_trial\) https:\/\/www\.outx\.ai\/pricing/);
    assert.match(err.fix, /Tell the person this and wait for them/);
    return true;
  });
});

test("any other API error passes the API's own message through, with a code for its status", async () => {
  const cases: Array<[number, string, boolean]> = [
    [400, "bad_input", false],
    [402, "plan_limit", false],
    [404, "not_found", false],
    [429, "rate_limited", true],
    [503, "upstream_error", true],
  ];
  for (const [status, code, retryable] of cases) {
    stubFetch(() => new Response(JSON.stringify({ error: "sort_by must be one of recent" }), { status }));
    await assert.rejects(new OutxClient("key").get("/api-posts"), (err: unknown) => {
      assert.ok(err instanceof ToolError);
      assert.equal(err.message, "sort_by must be one of recent");
      assert.equal(err.code, code, `status ${status}`);
      assert.equal(err.retryable, retryable);
      assert.ok(err.fix.length > 0);
      return true;
    });
  }
});

test("a LinkedIn task still running after the wait hands back its id instead of failing", async () => {
  const calls = stubFetch(() => new Response(JSON.stringify({ data: { status: "pending" } }), { status: 200 }));
  const client = new OutxClient("key", { pollBudgetMs: 30, pollEveryMs: 10 });
  const result = (await client.pollTask("t-1")) as { status: string; api_agent_task_id: string; message: string };
  assert.equal(result.status, "pending");
  assert.equal(result.api_agent_task_id, "t-1");
  assert.match(result.message, /linkedin_task_status/);
  assert.match(result.message, /Do not call the original tool again/);
  // A slow first fetch can leave room for one call only.
  assert.ok(calls.length >= 1 && calls.length <= 4, `polled ${calls.length} times`);
});

test("a failed LinkedIn action says it is not safe to retry", async () => {
  stubFetch(() => new Response(JSON.stringify({ data: { status: "failed", error: "LinkedIn said no", retryable: false } }), { status: 200 }));
  await assert.rejects(new OutxClient("key").pollTask("t-2"), (err: unknown) => {
    assert.ok(err instanceof ToolError);
    assert.equal(err.code, "upstream_error");
    assert.equal(err.retryable, false);
    assert.match(err.message, /LinkedIn said no/);
    assert.match(err.fix, /Check LinkedIn/);
    return true;
  });
});

test("a task LinkedIn refused with FUSE_LIMIT_EXCEEDED fails as rate_limited, not safe to retry", async () => {
  stubFetch(() => new Response(JSON.stringify({ data: { status: "failed", error: "Error: FUSE_LIMIT_EXCEEDED", retryable: false } }), { status: 200 }));
  await assert.rejects(new OutxClient("key").pollTask("t-fuse"), (err: unknown) => {
    assert.ok(err instanceof ToolError);
    assert.equal(err.code, "rate_limited");
    assert.equal(err.retryable, false);
    assert.match(err.message, /FUSE_LIMIT_EXCEEDED/);
    assert.match(err.fix, /try again next week/);
    return true;
  });
});

const status = (data: unknown, code = 200) => () => new Response(JSON.stringify(data), { status: code });
type Pending = { status: string; api_agent_task_id: string };

test("a status check that hangs is cut off at the wait and hands back the task id", { timeout: 3000 }, async () => {
  globalThis.fetch = ((_url: string, init?: RequestInit) =>
    new Promise((_resolve, reject) => {
      // A real hung request holds an open socket. This timer stands in for it,
      // so Node 20 does not end the test before the abort timer fires.
      const socket = setInterval(() => {}, 1000);
      init?.signal?.addEventListener("abort", () => {
        clearInterval(socket);
        reject(init.signal!.reason);
      });
    })) as typeof fetch;
  const result = (await new OutxClient("key", { pollBudgetMs: 50, pollEveryMs: 10 }).pollTask("t-hang")) as Pending;
  assert.equal(result.status, "pending");
  assert.equal(result.api_agent_task_id, "t-hang");
});

test("a status answer with no data object hands back the task id", async () => {
  stubFetch(status({}));
  const result = (await new OutxClient("key").pollTask("t-empty")) as Pending;
  assert.equal(result.status, "pending");
  assert.equal(result.api_agent_task_id, "t-empty");
});

test("an unknown task id fails as not_found; a refused one as not_allowed; a server error stays pending", async () => {
  stubFetch(status({ error: "Task not found" }, 404));
  await assert.rejects(new OutxClient("key").pollTask("t-gone"), (err: unknown) => {
    assert.ok(err instanceof ToolError);
    assert.equal(err.code, "not_found");
    assert.match(err.fix, /api_agent_task_id/);
    return true;
  });
  stubFetch(status({ error: "Invalid API key" }, 401));
  await assert.rejects(new OutxClient("key").pollTask("t-key"), (err: unknown) => err instanceof ToolError && err.code === "not_allowed");
  stubFetch(status({ error: "boom" }, 503));
  assert.equal(((await new OutxClient("key").pollTask("t-5xx")) as Pending).status, "pending");
});

test("a task that completes with no output says it completed", async () => {
  stubFetch(status({ data: { status: "completed" } }));
  assert.deepEqual(await new OutxClient("key").pollTask("t-done"), { status: "completed" });
});

test("a failed task with no retryable flag says the API did not say whether a retry is safe", async () => {
  stubFetch(status({ data: { status: "failed", error: "gone" } }));
  await assert.rejects(new OutxClient("key").pollTask("t-old"), (err: unknown) => {
    assert.ok(err instanceof ToolError);
    assert.equal(err.retryable, false);
    assert.match(err.fix, /did not say whether retrying is safe/);
    return true;
  });
});

test("a server error or unexpected failure in a tool that writes is not called safe to retry", () => {
  const parse = (r: { content: Array<{ text: string }> }) => JSON.parse(r.content[0].text).error;
  const fiveHundred = new ToolError("upstream_error", "HTTP 502", "Call again in a moment.", true);
  assert.equal(parse(errorResult(fiveHundred)).retryable, true);
  const write = parse(errorResult(fiveHundred, false));
  assert.equal(write.retryable, false);
  assert.match(write.fix, /may have run/);
  const thrown = parse(errorResult(new Error("socket hang up"), false));
  assert.equal(thrown.retryable, false);
  assert.match(thrown.fix, /may have run/);
  // A rate limit means the call did not run, so it stays retryable.
  assert.equal(parse(errorResult(new ToolError("rate_limited", "slow down", "Wait.", true), false)).retryable, true);
});

test("the wait counts from the time given, so a wait already used up hands back the id at once", async () => {
  const calls = stubFetch(status({ data: { status: "pending" } }));
  const result = (await new OutxClient("key", { pollBudgetMs: 25_000 }).pollTask("t-late", Date.now() - 25_000)) as Pending;
  assert.equal(result.status, "pending");
  assert.equal(result.api_agent_task_id, "t-late");
  assert.equal(calls.length, 0);
});

test("every API call has a deadline, so a stalled request cannot hang a tool", async () => {
  const signals: Array<AbortSignal | undefined> = [];
  globalThis.fetch = (async (_url: string, init?: RequestInit) => {
    signals.push(init?.signal ?? undefined);
    return new Response(JSON.stringify({ api_agent_task_id: "t-1" }), { status: 200 });
  }) as typeof fetch;
  const client = new OutxClient("key");
  await client.get("/api-watchlists");
  await client.post("/linkedin-agent/fetch-profile", {});
  await client.put("/api-keyword-watchlist", {});
  await client.delete("/api-keyword-watchlist", {});
  assert.equal(signals.length, 4);
  for (const signal of signals) assert.ok(signal instanceof AbortSignal);
});

test("a refused status check keeps the task id and the steps to fix it", async () => {
  stubFetch(status({ code: "extension_required", message: "No extension.", next_steps: [{ action: "install_extension", url: "https://outx.ai" }] }, 403));
  await assert.rejects(new OutxClient("key").pollTask("t-ext"), (err: unknown) => {
    assert.ok(err instanceof ToolError);
    assert.equal(err.code, "extension_needed");
    assert.match(err.message, /t-ext/);
    assert.match(err.fix, /install_extension/);
    assert.match(err.fix, /api_agent_task_id t-ext to linkedin_task_status/);
    assert.match(err.fix, /Do not call the original tool again/);
    return true;
  });
  stubFetch(status({ error: "bad id" }, 400));
  await assert.rejects(new OutxClient("key").pollTask("t-bad"), (err: unknown) => {
    assert.ok(err instanceof ToolError);
    assert.equal(err.code, "bad_input");
    assert.match(err.fix, /api_agent_task_id t-bad/);
    return true;
  });
});
