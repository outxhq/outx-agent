/**
 * Rewrites the README's "Available tools" section from the tool list in
 * src/tools/index.ts, so the count and the table cannot drift from the code.
 *
 * Run: npx tsx scripts/gen-tool-table.ts
 * It edits README.md in place between the two GENERATED TOOL TABLE markers.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { OutxClient } from "../src/client.js";
import { allTools } from "../src/tools/index.js";

// The tool factories only keep the client for later calls, so a stub is
// enough to collect every name and description.
const tools = allTools({} as OutxClient);

const SECTIONS: Array<{ label: string; note: string; pick: (sets: string[] | "always") => boolean }> = [
  {
    label: "Mentions set (`mentions`)",
    note: "Watchlists and the posts they catch. `account_get` is listed in every set.",
    pick: (sets) => sets === "always" || sets.includes("mentions"),
  },
  {
    label: "LinkedIn set (`linkedin`)",
    note: "Direct LinkedIn reads and actions through the OutX Chrome extension. Slow ones wait up to 25 seconds, then hand back a task id for `linkedin_task_status`. `account_get` is listed in every set.",
    pick: (sets) => sets !== "always" && sets.includes("linkedin"),
  },
];

/**
 * The first two sentences of the tool's own description. A tool description is
 * written for the agent and runs long; the README is a catalogue, and the
 * opening two sentences are the part a human is scanning for.
 */
function summarize(description: string): string {
  const sentences = description.split(/(?<=\.)\s+(?=[A-Z`])/);
  return sentences.slice(0, 2).join(" ").replace(/\|/g, "\\|");
}

const lines: string[] = [
  `## Available tools (${tools.length})`,
  "",
  "Both sets are on by default. Pick one with the environment variable `OUTX_TOOLSETS`, for example `OUTX_TOOLSETS=mentions`.",
  "",
];

for (const section of SECTIONS) {
  const rows = tools.filter((t) => section.pick(t.sets as string[] | "always"));
  lines.push(`### ${section.label}`, "", section.note, "");
  lines.push("| Tool | Description |", "|------|-------------|");
  for (const tool of rows) {
    lines.push(`| \`${tool.name}\` | ${summarize(tool.description)} |`);
  }
  lines.push("");
}

lines.push(
  "> **Chrome extension:** on a paid plan or trial, listening works with nothing to install. The free plan runs through your own [Chrome extension](https://www.outx.ai/docs/resources/chrome-extension). Anything that acts as you on LinkedIn (likes, comments, messages, profile lookups) uses your extension on every plan, and so do company watchlists. Each tool that needs it says so in its description."
);

const BEGIN = "<!-- BEGIN GENERATED TOOL TABLE -->";
const END = "<!-- END GENERATED TOOL TABLE -->";

const readmePath = fileURLToPath(new URL("../README.md", import.meta.url));
const readme = readFileSync(readmePath, "utf8");

const begin = readme.indexOf(BEGIN);
const end = readme.indexOf(END);
if (begin === -1 || end === -1 || end < begin) {
  console.error(
    `README.md is missing the ${BEGIN} / ${END} markers around the tool table.`
  );
  process.exit(1);
}

const updated =
  readme.slice(0, begin + BEGIN.length) +
  "\n\n" +
  lines.join("\n") +
  "\n\n" +
  readme.slice(end);

writeFileSync(readmePath, updated);
console.log(`README.md tool table regenerated: ${tools.length} tools.`);
