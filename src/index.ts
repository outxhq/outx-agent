#!/usr/bin/env node

import { readFileSync } from "node:fs";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { OutxClient } from "./client.js";
import { registerTools } from "./tools/define.js";
import { allTools, parseToolsets } from "./tools/index.js";
import { instructionsFor } from "./instructions.js";

const apiKey = process.env.OUTX_API_KEY;
if (!apiKey) {
  console.error(
    "Error: OUTX_API_KEY environment variable is required.\n" +
      "Get your key at https://mentions.outx.ai/api-doc\n" +
      "Or skip the key and use the hosted server: https://mcp.outx.ai"
  );
  process.exit(1);
}

// Read from package.json at run time, so a release bumps one file. The path
// is the same from src/ (development) and dist/ (the published package).
const VERSION: string = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8")
).version;

// OUTX_TOOLSETS picks the tool sets: "mentions", "linkedin", or both (the default).
let sets: ReturnType<typeof parseToolsets>;
try {
  sets = parseToolsets(process.env.OUTX_TOOLSETS);
} catch (error) {
  console.error(`Error: ${(error as Error).message}`);
  process.exit(1);
}

const server = new McpServer({ name: "outx", version: VERSION }, { instructions: instructionsFor(sets) });

// Every API call names this connector and the agent that runs it, read from
// the agent's initialize handshake at call time.
const client = new OutxClient(apiKey, {
  version: VERSION,
  clientInfo: () => server.server.getClientVersion(),
});

registerTools(server, allTools(client), sets);

const transport = new StdioServerTransport();
await server.connect(transport);
