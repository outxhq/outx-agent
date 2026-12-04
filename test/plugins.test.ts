// The plugin and extension files that install OutX in one step: each is valid
// JSON, carries the package version, and points at the hosted server.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (path: string) => JSON.parse(readFileSync(new URL(`../${path}`, import.meta.url), "utf8"));
const pkg = read("package.json");
const HOSTED = "https://mcp.outx.ai";

test("every plugin file is valid JSON with the package version", () => {
  for (const path of [".claude-plugin/plugin.json", ".cursor-plugin/plugin.json", ".grok-plugin/plugin.json", "gemini-extension.json"]) {
    assert.equal(read(path).version, pkg.version, `${path} version`);
  }
  assert.equal(read(".claude-plugin/marketplace.json").plugins[0].version, pkg.version, ".claude-plugin/marketplace.json plugins[0].version");
  for (const path of [".claude-plugin/marketplace.json", ".cursor-plugin/marketplace.json"]) {
    assert.equal(read(path).plugins[0].name, "outx", path);
  }
});

test("the Claude Code plugin ships the skill and no server; the others point at the hosted link", () => {
  const claude = read(".claude-plugin/plugin.json");
  assert.deepEqual(claude.skills, ["./skills/outx"]);
  assert.equal(claude.mcpServers, undefined);
  assert.equal(read("gemini-extension.json").mcpServers.outx.httpUrl, HOSTED);
  assert.equal(read(".grok-plugin/plugin.json").mcpServers.outx.url, HOSTED);
  assert.equal(read(".cursor-plugin/plugin.json").mcpServers.outx.url, HOSTED);
  assert.deepEqual(read("mcp.json"), { outx: { type: "http", url: HOSTED } });
});

test("npm ships the skill file", () => {
  assert.ok(pkg.files.includes("skills/outx/SKILL.md"));
});

// The MCP registry refuses a publish when the npm package's mcpName differs
// from the server name, or when the package version is not on npm.
test("server.json matches the npm package and points at the hosted link", () => {
  const server = read("server.json");
  // The name is permanent once published. The ai.outx namespace is proved by
  // a DNS record on outx.ai.
  assert.equal(server.name, "ai.outx/outx");
  assert.equal(server.name, pkg.mcpName);
  assert.equal(server.version, pkg.version);
  assert.ok(server.description.length <= 100, "the registry caps the description at 100 characters");
  assert.deepEqual(server.remotes, [{ type: "streamable-http", url: HOSTED }]);
  assert.equal(server.packages[0].identifier, pkg.name);
  assert.equal(server.packages[0].version, pkg.version);
});
