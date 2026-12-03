// End to end: start the real server entry over stdio, as an agent does, with
// fetch replaced by test/fixtures/echo-fetch.mjs so nothing reaches the API.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, existsSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const root = fileURLToPath(new URL("..", import.meta.url));
const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const tempDir = mkdtempSync(join(tmpdir(), "outx-mcp-test-"));
const fetchLog = join(tempDir, "fetch.log");

const open: Client[] = [];
after(async () => {
  await Promise.all(open.map((c) => c.close()));
  rmSync(tempDir, { recursive: true, force: true });
});

async function connect(toolsets?: string): Promise<Client> {
  const client = new Client({ name: "test-agent", version: "9.9.9" });
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "",
    OUTX_API_KEY: "test-key",
    OUTX_TEST_FETCH_LOG: fetchLog,
  };
  if (toolsets !== undefined) env.OUTX_TOOLSETS = toolsets;
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: ["--import", "tsx", "--import", "./test/fixtures/echo-fetch.mjs", "src/index.ts"],
      cwd: root,
      env,
      stderr: "pipe",
    })
  );
  open.push(client);
  return client;
}

const MENTIONS = [
  "account_get",
  "post_interactions_list",
  "post_list",
  "watchlist_create",
  "watchlist_delete",
  "watchlist_get",
  "watchlist_list",
  "watchlist_update",
];
const LINKEDIN = [
  "linkedin_company_get",
  "linkedin_company_posts_list",
  "linkedin_connection_request_send",
  "linkedin_connections_list",
  "linkedin_message_send",
  "linkedin_post_comment",
  "linkedin_post_like",
  "linkedin_profile_get",
  "linkedin_profile_posts_list",
  "linkedin_profile_search",
  "linkedin_task_status",
];

const names = async (client: Client) => (await client.listTools()).tools.map((t) => t.name).sort();

test("tools/list returns exactly the 19 spec names, each with a title and hints", async () => {
  const client = await connect();
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((t) => t.name).sort(), [...MENTIONS, ...LINKEDIN].sort());
  for (const tool of tools) {
    assert.equal(typeof tool.annotations?.title, "string", tool.name);
    assert.equal(typeof tool.annotations?.readOnlyHint, "boolean", tool.name);
    assert.equal(typeof tool.annotations?.destructiveHint, "boolean", tool.name);
    assert.equal(typeof tool.annotations?.idempotentHint, "boolean", tool.name);
    assert.equal(typeof tool.annotations?.openWorldHint, "boolean", tool.name);
  }
});

test("input schemas reach the agent with their descriptions and limits", async () => {
  const { tools } = await (await connect()).listTools();
  const keywords = tools.find((t) => t.name === "watchlist_update")!.inputSchema.properties!.keywords as { description?: string; minItems?: number };
  assert.match(keywords.description ?? "", /at least one/);
  assert.equal(keywords.minItems, 1);
});

test("OUTX_TOOLSETS=mentions lists the 8 Mentions tools", async () => {
  assert.deepEqual(await names(await connect("mentions")), MENTIONS);
});

test("OUTX_TOOLSETS=linkedin lists the 11 LinkedIn tools plus account_get", async () => {
  assert.deepEqual(await names(await connect("linkedin")), ["account_get", ...LINKEDIN].sort());
});

test("a tool outside the chosen sets is refused as unknown and reaches no API", async () => {
  const client = await connect("mentions");
  const before = existsSync(fetchLog) ? readFileSync(fetchLog, "utf8") : "";
  const result = (await client
    .callTool({ name: "linkedin_post_like", arguments: { social_urn: "urn:li:activity:1" } })
    .catch((err: Error) => ({ isError: true, content: [{ text: err.message }] }))) as {
    isError?: boolean;
    content: Array<{ text: string }>;
  };
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /linkedin_post_like/);
  assert.match(result.content[0].text, /not found/i);
  const afterLog = existsSync(fetchLog) ? readFileSync(fetchLog, "utf8") : "";
  assert.equal(afterLog, before);
});

test("the server reports the package version and sends short instructions on connect", async () => {
  const client = await connect();
  assert.equal(client.getServerVersion()?.version, pkg.version);
  const instructions = client.getInstructions() ?? "";
  assert.ok(instructions.length > 0 && instructions.length < 1200, `instructions are ${instructions.length} characters`);
  for (const name of ["account_get", "watchlist_list", "post_list"]) assert.ok(instructions.includes(name));
});

test("a tool call carries the agent's name from the handshake and the package version", async () => {
  const client = await connect();
  const result = (await client.callTool({ name: "account_get", arguments: {} })) as {
    content: Array<{ text: string }>;
  };
  const echoed = JSON.parse(result.content[0].text);
  const expected = `outx-mcp-server/${pkg.version} (test-agent/9.9.9)`;
  assert.equal(echoed.headers["User-Agent"], expected);
  assert.equal(echoed.headers["x-outx-client"], expected);
});

test("a missing extension comes back in the one error shape with what to do", async () => {
  const client = await connect();
  const result = (await client.callTool({
    name: "linkedin_profile_get",
    arguments: { profile_slug: "ellena" },
  })) as { isError?: boolean; content: Array<{ text: string }> };
  assert.equal(result.isError, true);
  const { error } = JSON.parse(result.content[0].text);
  assert.equal(error.code, "extension_needed");
  assert.equal(error.retryable, false);
  assert.match(error.message, /Extension required: This endpoint needs the OutX Chrome extension/);
  assert.match(error.fix, /\(install_extension\) https:\/\/chromewebstore\.google\.com\//);
});

test("a bad input comes back in the one error shape", async () => {
  const client = await connect();
  const result = (await client.callTool({ name: "linkedin_post_like", arguments: {} })) as {
    isError?: boolean;
    content: Array<{ text: string }>;
  };
  assert.equal(result.isError, true);
  const { error } = JSON.parse(result.content[0].text);
  assert.deepEqual(Object.keys(error).sort(), ["code", "fix", "message", "retryable"]);
  assert.equal(error.code, "bad_input");
});

test("inputs that fail the schema come back in the one error shape", async () => {
  const client = await connect();
  const result = (await client.callTool({ name: "post_list", arguments: { page: "two" } })) as {
    isError?: boolean;
    content: Array<{ text: string }>;
  };
  assert.equal(result.isError, true);
  const { error } = JSON.parse(result.content[0].text);
  assert.equal(error.code, "bad_input");
  assert.match(error.fix, /schema/);
});

test("a misspelled OUTX_TOOLSETS stops startup with a message naming the sets", () => {
  const run = spawnSync(process.execPath, ["--import", "tsx", "src/index.ts"], {
    cwd: root,
    env: { PATH: process.env.PATH ?? "", OUTX_API_KEY: "test-key", OUTX_TOOLSETS: "mention" },
    encoding: "utf8",
    timeout: 20_000,
  });
  assert.equal(run.status, 1, run.stderr);
  assert.match(run.stderr, /OUTX_TOOLSETS/);
  assert.match(run.stderr, /mentions/);
  assert.match(run.stderr, /linkedin/);
});

test("the connect instructions name the pending field and ask for a yes before a required or excluded word change", async () => {
  const instructions = (await connect()).getInstructions() ?? "";
  assert.match(instructions, /A pending answer carries api_agent_task_id/);
  assert.match(instructions, /required or excluded words sent without keywords/);
});

test("with only the LinkedIn set, the first step names no Mentions tool", async () => {
  const instructions = (await connect("linkedin")).getInstructions() ?? "";
  assert.match(instructions, /account_get/);
  assert.doesNotMatch(instructions, /watchlist_list|post_list/);
});
