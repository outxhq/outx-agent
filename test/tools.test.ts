import { test } from "node:test";
import assert from "node:assert/strict";
import { allTools, parseToolsets } from "../src/tools/index.js";
import { annotations, isListed, registerTools, UNTRUSTED } from "../src/tools/define.js";
import { ToolError } from "../src/errors.js";
import { EXTENSION_NOTE } from "../src/tools/extension.js";

const tools = allTools({} as never);
const byName = Object.fromEntries(tools.map((t) => [t.name, t]));

// The names the hosted server at mcp.outx.ai uses too.
const MENTIONS = [
  "account_get",
  "watchlist_list",
  "watchlist_get",
  "watchlist_create",
  "watchlist_update",
  "watchlist_delete",
  "post_list",
  "post_interactions_list",
];
const LINKEDIN = [
  "linkedin_profile_get",
  "linkedin_profile_posts_list",
  "linkedin_profile_search",
  "linkedin_company_get",
  "linkedin_company_posts_list",
  "linkedin_connections_list",
  "linkedin_post_like",
  "linkedin_post_comment",
  "linkedin_message_send",
  "linkedin_connection_request_send",
  "linkedin_task_status",
];

const listed = (value: string | undefined) => {
  const sets = parseToolsets(value);
  return tools.filter((t) => isListed(t, sets)).map((t) => t.name);
};

test("the tool list holds exactly the 19 names, each once", () => {
  assert.deepEqual(tools.map((t) => t.name).sort(), [...MENTIONS, ...LINKEDIN].sort());
});

test("OUTX_TOOLSETS picks the sets; account_get is in every one", () => {
  assert.deepEqual(listed("mentions").sort(), [...MENTIONS].sort());
  assert.deepEqual(listed("linkedin").sort(), ["account_get", ...LINKEDIN].sort());
  assert.equal(listed(undefined).length, 19);
  assert.equal(listed("").length, 19);
  assert.equal(listed("mentions,linkedin").length, 19);
  assert.deepEqual(listed(" Mentions , ").sort(), [...MENTIONS].sort());
});

test("an unknown word in OUTX_TOOLSETS is refused, naming the sets that exist", () => {
  for (const value of ["mention", "mentions,linkdin", "agents"]) {
    assert.throws(() => parseToolsets(value), (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /OUTX_TOOLSETS/);
      assert.match(err.message, /mentions/);
      assert.match(err.message, /linkedin/);
      return true;
    }, value);
  }
});

test("a server error in a tool that writes comes back not safe to retry; in a read it stays retryable", async () => {
  const handlers: Record<string, (p: unknown) => Promise<{ content: Array<{ text: string }> }>> = {};
  const fake = { tool: (name: string, _d: unknown, _i: unknown, _a: unknown, h: never) => (handlers[name] = h) };
  const failing = tools.map((t) => ({ ...t, run: async () => { throw new ToolError("upstream_error", "HTTP 502", "Call again.", true); } }));
  registerTools(fake as never, failing, parseToolsets(undefined));
  const retryable = async (name: string) => JSON.parse((await handlers[name]({})).content[0].text).error.retryable;
  assert.equal(await retryable("watchlist_create"), false);
  assert.equal(await retryable("linkedin_post_like"), false);
  assert.equal(await retryable("post_list"), true);
});

test("safety labels follow the spec", () => {
  const destructive = [
    "watchlist_delete",
    "watchlist_update",
    "linkedin_post_like",
    "linkedin_post_comment",
    "linkedin_message_send",
    "linkedin_connection_request_send",
  ];
  const writes = [...destructive, "watchlist_create"];
  for (const tool of tools) {
    const a = annotations(tool);
    assert.equal(typeof a.title, "string", tool.name);
    assert.ok(a.title.length > 0, tool.name);
    const isRead = !writes.includes(tool.name);
    assert.equal(a.readOnlyHint, isRead, `${tool.name} readOnlyHint`);
    assert.equal(a.destructiveHint, destructive.includes(tool.name), `${tool.name} destructiveHint`);
    // watchlist_delete is not idempotent: a retry by name can find a new list of the same name.
    // A LinkedIn read queues a new extension task each call, so it is not idempotent either.
    const queuesTask = tool.name.startsWith("linkedin_") && tool.name !== "linkedin_task_status";
    assert.equal(a.idempotentHint, isRead && !queuesTask, `${tool.name} idempotentHint`);
    assert.equal(
      a.openWorldHint,
      tool.name.startsWith("linkedin_") && tool.name !== "linkedin_task_status",
      `${tool.name} openWorldHint`
    );
  }
});

test("every tool that returns text strangers wrote says to treat it as data", () => {
  const strangersText = [
    "post_list",
    "post_interactions_list",
    "linkedin_profile_get",
    "linkedin_profile_posts_list",
    "linkedin_profile_search",
    "linkedin_company_get",
    "linkedin_company_posts_list",
    "linkedin_connections_list",
    "linkedin_task_status",
  ];
  for (const name of strangersText) {
    assert.ok(byName[name].description.includes(UNTRUSTED), `${name} lacks the untrusted text line`);
  }
});

test("every tool that runs through the extension on every plan says so", () => {
  // Company watchlists need the extension; the hosted text says so on watchlist_create only.
  for (const name of [...LINKEDIN.filter((n) => n !== "linkedin_task_status"), "watchlist_create"]) {
    assert.ok(byName[name].description.includes(EXTENSION_NOTE), `${name} does not name the extension`);
  }
  for (const name of ["post_list", "watchlist_list", "account_get"]) {
    assert.ok(!byName[name].description.includes(EXTENSION_NOTE), `${name} should not carry the every-plan note`);
  }
});

test("every tool name a description or input mentions is a real tool", () => {
  const names = new Set(tools.map((t) => t.name));
  const mention = /\b(account|watchlist|post|linkedin)_[a-z_]*[a-z]\b/g;
  for (const tool of tools) {
    const texts = [tool.description, ...Object.values(tool.input).map((s) => (s as { description?: string }).description ?? "")];
    for (const text of texts) {
      for (const found of text.match(mention) ?? []) {
        // Input names such as watchlist_id and post_id are not tool names.
        if (/_(id|name|urn|urns|url|slug|type|text|level|term|email|title)$/.test(found)) continue;
        if (found === "linkedin_post_url" || found === "linkedin_post_slug") continue;
        assert.ok(names.has(found), `${tool.name} mentions ${found}, which is not a tool`);
      }
    }
  }
});

test("every id input says which tool returns it", () => {
  for (const tool of tools) {
    for (const [field, schema] of Object.entries(tool.input)) {
      // geo_urn is a LinkedIn place id that no tool returns.
      if (!/(_id|_urn|_urns)$/.test(field) || field === "geo_urn") continue;
      const text = (schema as { description?: string }).description ?? "";
      assert.match(text, /\b(account|watchlist|post|linkedin)_[a-z_]+\b/, `${tool.name}.${field} names no tool`);
    }
  }
});

test("examples name only ellena", () => {
  for (const tool of tools) {
    const text = JSON.stringify([tool.description, Object.values(tool.input).map((s) => (s as { description?: string }).description)]);
    for (const slug of text.match(/linkedin\.com\/in\/([a-z0-9-]+)/gi) ?? []) {
      assert.match(slug, /\/in\/ellena$/i, `${tool.name} names ${slug}`);
    }
  }
});
