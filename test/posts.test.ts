import { test } from "node:test";
import assert from "node:assert/strict";
import { ToolError } from "../src/errors.js";
import { stubTools, TEAM_LISTS, type Call } from "./helpers.js";

const POSTS = {
  data: [
    { id: "p1", social_urn: "urn:li:activity:7000000000000000000", verdict: "best_fit", verdict_reason: "A founder asking for a monitoring tool." },
    { id: "p2", verdict: null, verdict_reason: null },
  ],
  count: 2,
};
const answer = (call: Call) => (call.path === "/api-watchlists" ? TEAM_LISTS : POSTS);

test("post_list passes verdict and verdict_reason through", async () => {
  const { tools } = stubTools(answer);
  const text = (await tools.post_list.run({ watchlist_id: "w1" })) as string;
  const parsed = JSON.parse(text);
  assert.equal(parsed.data[0].verdict, "best_fit");
  assert.equal(parsed.data[0].verdict_reason, "A founder asking for a monitoring tool.");
  assert.equal(parsed.data[1].verdict, null);
  assert.equal(parsed.data[0].post_url, "https://www.linkedin.com/feed/update/urn:li:activity:7000000000000000000/");
  assert.equal(parsed.data[1].post_url, undefined);
});

test("post_list description names the fields the next tools need", () => {
  const { tools } = stubTools();
  for (const word of ["verdict", "verdict_reason", "post_url", "social_urn", "author_url", "count", "linkedin_post_like"]) {
    assert.ok(tools.post_list.description.includes(word), `description is missing ${word}`);
  }
});

test("post_list with no watchlist calls the API without watchlist_id", async () => {
  const { tools, calls } = stubTools(answer);
  await tools.post_list.run({});
  assert.deepEqual(calls, [{ method: "GET", path: "/api-posts", data: {} }]);
});

test("post_list refuses a blank watchlist name or id instead of reading every watchlist", async () => {
  const { tools, calls } = stubTools(answer);
  for (const ref of [{ watchlist_name: "  " }, { watchlist_id: "" }, { watchlist_id: " " }]) {
    await assert.rejects(tools.post_list.run(ref), (err: unknown) => err instanceof ToolError && err.code === "bad_input");
  }
  assert.equal(calls.length, 0);
});

test("post_list resolves a watchlist name and sends real types as the API reads them", async () => {
  const { tools, calls } = stubTools(answer);
  await tools.post_list.run({
    watchlist_name: "AI hiring",
    page: 2,
    page_size: 50,
    trending: true,
    saved: false,
    seniority_level: ["VP", "CXO/Founder"],
    relevance_level: ["high"],
    labels: "default,hiring",
  });
  assert.equal(calls[0].path, "/api-watchlists");
  assert.deepEqual(calls[1].data, {
    page: "2",
    page_size: "50",
    trending: "true",
    is_saved: "false",
    seniority_level: "VP,CXO/Founder",
    relevance_level: "high",
    labels: "default,hiring",
    watchlist_id: "w-ai",
  });
});

test("post_interactions_list needs a watchlist and takes its name", async () => {
  const { tools, calls } = stubTools(answer);
  await assert.rejects(tools.post_interactions_list.run({}), /This tool needs a watchlist/);
  await tools.post_interactions_list.run({ watchlist_name: "Founders", page_size: 100, actor_ids: ["a", "b"] });
  assert.deepEqual(calls.at(-1), {
    method: "GET",
    path: "/api-interactions",
    data: { page_size: "100", actor_ids: "a,b", watchlist_id: "w-ppl" },
  });
});
