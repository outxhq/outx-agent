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
  for (const path of [".claude-plugin/marketplace.json", ".cursor-plugin/marketplace.json"]) {
    assert.equal(read(path).plugins[0].name, "outx", path);
  }
});

test("every plugin ships the skill and points at the hosted link", () => {
  const claude = read(".claude-plugin/plugin.json");
  assert.deepEqual(claude.skills, ["./skills/outx"]);
  assert.deepEqual(claude.mcpServers, { outx: { type: "http", url: HOSTED } });
  assert.equal(read("gemini-extension.json").mcpServers.outx.httpUrl, HOSTED);
  assert.equal(read(".grok-plugin/plugin.json").mcpServers.outx.url, HOSTED);
  assert.equal(read(".cursor-plugin/plugin.json").mcpServers.outx.url, HOSTED);
  assert.deepEqual(read("mcp.json"), { outx: { type: "http", url: HOSTED } });
});

test("server.json lists the hosted link and the npm package at its published version", () => {
  const server = read("server.json");
  assert.equal(server.name, "ai.outx/outx");
  assert.equal(pkg.mcpName, server.name);
  assert.deepEqual(server.remotes, [{ type: "streamable-http", url: HOSTED }]);
  const npm = server.packages.find((p: { registryType: string }) => p.registryType === "npm");
  assert.equal(npm.identifier, pkg.name);
  assert.equal(npm.version, pkg.version);
  assert.ok(npm.environmentVariables.some((v: { name: string }) => v.name === "OUTX_API_KEY"));
});

test("npm ships the skill file", () => {
  assert.ok(pkg.files.includes("skills/outx/SKILL.md"));
});
