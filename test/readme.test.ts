// The README maps every 1.x tool name to its 2.0.0 name, so a person with a
// saved prompt or permission list can find the new name.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { allTools } from "../src/tools/index.js";

const OLD_NAMES = [
  "list_watchlists",
  "create_keyword_watchlist",
  "list_keyword_watchlists",
  "update_keyword_watchlist",
  "delete_keyword_watchlist",
  "create_people_watchlist",
  "list_people_watchlists",
  "update_people_watchlist",
  "delete_people_watchlist",
  "create_company_watchlist",
  "list_company_watchlists",
  "update_company_watchlist",
  "delete_company_watchlist",
  "create_reddit_watchlist",
  "list_reddit_watchlists",
  "update_reddit_watchlist",
  "delete_reddit_watchlist",
  "get_posts",
  "get_interactions",
  "like_watchlist_post",
  "comment_on_watchlist_post",
  "fetch_linkedin_profile",
  "fetch_linkedin_profile_posts",
  "like_linkedin_post",
  "comment_on_linkedin_post",
  "fetch_linkedin_company",
  "fetch_linkedin_company_posts",
  "send_linkedin_message",
  "send_linkedin_connection_request",
  "search_linkedin_profiles",
  "fetch_linkedin_connections",
  "get_task_status",
  "get_team",
];

const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
const section = readme.slice(readme.indexOf("## Moving from 1.x"));
const rows = new Map(
  [...section.matchAll(/^\| `([a-z_]+)` \| `([a-z_]+)`.*\|$/gm)].map((m) => [m[1], m[2]])
);

test("the 1.x table has a row for each of the 33 old tool names", () => {
  assert.equal(OLD_NAMES.length, 33);
  for (const name of OLD_NAMES) assert.ok(rows.has(name), `${name} has no row in the README table`);
  assert.equal(rows.size, 33);
});

test("every new name in the table is a real tool", () => {
  const names = new Set(allTools({} as never).map((t) => t.name));
  for (const [oldName, newName] of rows) assert.ok(names.has(newName), `${oldName} maps to ${newName}, which is not a tool`);
});

test("every tool name in the agent instructions file is a real tool", () => {
  const names = new Set(allTools({} as never).map((t) => t.name));
  const skill = readFileSync(new URL("../skills/outx/SKILL.md", import.meta.url), "utf8");
  const mentioned = [...skill.matchAll(/`((?:account|watchlist|post|linkedin)_[a-z_]+)`/g)].map((m) => m[1]);
  assert.ok(mentioned.length >= 19, `only ${mentioned.length} tool mentions found`);
  // Input names that share a prefix with tools.
  const inputs = new Set(["watchlist_id", "watchlist_name", "post_id"]);
  for (const name of mentioned) {
    if (inputs.has(name)) continue;
    assert.ok(names.has(name), `SKILL.md names ${name}, which is not a tool`);
  }
  for (const name of names) assert.ok(skill.includes(`\`${name}\``), `SKILL.md never names ${name}`);
});
