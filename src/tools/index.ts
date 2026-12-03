/**
 * The tool list: every tool the server can offer, in the order it lists them.
 * The names match the hosted server at https://mcp.outx.ai.
 */
import type { OutxClient } from "../client.js";
import { accountTools } from "./account.js";
import { PUBLIC_SETS, type ToolDef, type ToolSet } from "./define.js";
import { linkedinTools } from "./linkedin.js";
import { postTools } from "./posts.js";
import { watchlistTools } from "./watchlists.js";

export function allTools(client: OutxClient): ToolDef[] {
  return [...accountTools(client), ...watchlistTools(client), ...postTools(client), ...linkedinTools(client)];
}

/**
 * The sets named in OUTX_TOOLSETS, a comma-separated list such as
 * "mentions" or "mentions,linkedin". Unset or blank means both. An unknown
 * word throws, so a misspelled set stops startup instead of quietly
 * listing other tools.
 */
export function parseToolsets(value: string | undefined): Set<ToolSet> {
  const words = (value ?? "")
    .split(",")
    .map((word) => word.trim().toLowerCase())
    .filter(Boolean);
  const unknown = words.filter((word) => !(PUBLIC_SETS as readonly string[]).includes(word));
  if (unknown.length) {
    throw new Error(
      `OUTX_TOOLSETS names ${unknown.map((w) => `"${w}"`).join(", ")}, which is not a tool set. ` +
        `Use ${PUBLIC_SETS.join(", ")} or both (${PUBLIC_SETS.join(",")}), or leave it unset for both.`
    );
  }
  const known = PUBLIC_SETS.filter((set) => words.includes(set));
  return new Set(known.length ? known : PUBLIC_SETS);
}
