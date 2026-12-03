import { test } from "node:test";
import assert from "node:assert/strict";
import { ToolError } from "../src/errors.js";
import { stubTools, TEAM_LISTS, type Call } from "./helpers.js";

const answer = (call: Call) => {
  if (call.path === "/api-watchlists") return structuredClone(TEAM_LISTS);
  if (call.method === "GET" && call.path === "/api-keyword-watchlist") {
    return {
      id: "w-ai",
      slug: "ai-hiring",
      keyword_tracking: [
        { primary_keyword: "hiring ai", required_keywords: ["engineer"], excluded_keywords: [], include_all_required: false },
        { primary_keyword: "ml jobs", required_keywords: null, excluded_keywords: ["intern"], include_all_required: true },
      ],
    };
  }
  if (call.method === "POST") return { id: "w-new", slug: "new-list", created: true };
  return { id: "w-ai", updated: true };
};

const rejectsWith = (promise: Promise<unknown>, code: string, pattern?: RegExp) =>
  assert.rejects(promise, (err: unknown) => {
    assert.ok(err instanceof ToolError, String(err));
    assert.equal(err.code, code);
    if (pattern) assert.match(`${err.message} ${err.fix}`, pattern);
    return true;
  });

test("watchlist_create routes each type to its endpoint and returns the app link", async () => {
  const { tools, calls } = stubTools(answer);
  const routes = {
    keyword: ["/api-keyword-watchlist", { prompt: "Founders asking for a listening tool" }],
    reddit: ["/api-reddit-watchlist", { keywords: ["social listening"] }],
    people: ["/api-people-watchlist", { profiles: ["ellena"] }],
    company: ["/api-company-watchlist", { companies: ["outx"] }],
  } as const;
  for (const [type, [path, inputs]] of Object.entries(routes)) {
    const text = (await tools.watchlist_create.run({ type, ...inputs })) as string;
    assert.equal(calls.at(-1)!.path, path);
    const answerBody = JSON.parse(text.slice(text.indexOf("{")));
    assert.equal(answerBody.id, "w-new");
    assert.equal(
      answerBody.app_url,
      type === "reddit" ? "https://mentions.outx.ai/watchlist/reddit/new-list" : "https://mentions.outx.ai/watchlist/new-list"
    );
  }
});

test("watchlist_create sends a retry key, the same one for an identical retry", async () => {
  const { tools, calls } = stubTools(answer);
  await tools.watchlist_create.run({ type: "keyword", keywords: ["ai hiring"], objective: "Teams hiring AI engineers" });
  await tools.watchlist_create.run({ type: "keyword", keywords: ["ai hiring"], objective: "Teams hiring AI engineers" });
  await tools.watchlist_create.run({ type: "keyword", keywords: ["ml hiring"], objective: "Teams hiring AI engineers" });
  await tools.watchlist_create.run({ type: "keyword", keywords: ["ml hiring"], idempotency_key: "mine" });
  const keys = calls.map((c) => (c.data as { idempotency_key: string }).idempotency_key);
  assert.equal(keys[0], keys[1]);
  assert.notEqual(keys[0], keys[2]);
  assert.equal(keys[3], "mine");
  assert.ok(keys[0].length <= 128);
});

test("watchlist_create refuses inputs the type does not use, and prompt with keywords", async () => {
  const { tools, calls } = stubTools(answer);
  await rejectsWith(tools.watchlist_create.run({ type: "people", profiles: ["ellena"], keywords: ["x"] }), "bad_input", /keywords is for keyword and reddit/);
  await rejectsWith(tools.watchlist_create.run({ type: "company", companies: ["outx"], labels: ["x"] }), "bad_input");
  await rejectsWith(tools.watchlist_create.run({ type: "keyword", prompt: "a", keywords: ["x"] }), "bad_input");
  await rejectsWith(tools.watchlist_create.run({ type: "company" }), "bad_input", /companies/);
  assert.equal(calls.length, 0);
});

test("watchlist_create refuses objective on people and company lists, and keyword extras with prompt", async () => {
  const { tools, calls } = stubTools(answer);
  await rejectsWith(tools.watchlist_create.run({ type: "people", profiles: ["ellena"], objective: "x" }), "bad_input", /objective/);
  await rejectsWith(tools.watchlist_create.run({ type: "company", companies: ["outx"], objective: "x" }), "bad_input", /objective/);
  for (const extra of [{ objective: "x" }, { labels: ["x"] }, { required_keywords: ["x"] }, { excluded_keywords: ["x"] }]) {
    await rejectsWith(tools.watchlist_create.run({ type: "keyword", prompt: "Founders asking for a listening tool", ...extra }), "bad_input", /prompt/);
  }
  assert.equal(calls.length, 0);
});

test("a watchlist name resolves to its id; unknown and shared names fail with a fix", async () => {
  const { tools, calls } = stubTools(answer);
  const got = JSON.parse((await tools.watchlist_get.run({ watchlist_name: "ai HIRING " })) as string);
  assert.equal(calls[1].path, "/api-keyword-watchlist");
  assert.deepEqual(calls[1].data, { id: "w-ai" });
  assert.equal(got.app_url, "https://mentions.outx.ai/watchlist/ai-hiring");

  await rejectsWith(tools.watchlist_get.run({ watchlist_name: "Nope" }), "not_found", /watchlist_list/);
  await rejectsWith(tools.watchlist_get.run({ watchlist_id: "w-gone" }), "not_found", /watchlist_list/);
  await rejectsWith(tools.watchlist_delete.run({ watchlist_name: "twins" }), "bad_input", /w-dup1 \(keyword\), w-dup2 \(company\)/);
  await rejectsWith(tools.watchlist_get.run({ watchlist_id: "w-ai", watchlist_name: "AI hiring" }), "bad_input");
  assert.ok(!calls.some((c) => c.method === "DELETE"), "nothing was deleted");
});

test("watchlist_update with only required words applies them to every current keyword", async () => {
  const { tools, calls } = stubTools(answer);
  await tools.watchlist_update.run({ watchlist_id: "w-ai", required_keywords: ["remote"] });
  const put = calls.find((c) => c.method === "PUT")!;
  assert.equal(put.path, "/api-keyword-watchlist");
  assert.deepEqual(put.data, {
    id: "w-ai",
    keywords: [
      { keyword: "hiring ai", required_keywords: ["remote"], excluded_keywords: [], include_all_required: false },
      { keyword: "ml jobs", required_keywords: ["remote"], excluded_keywords: ["intern"], include_all_required: true },
    ],
  });
});

test("watchlist_update with append adds keywords instead of replacing them", async () => {
  const { tools, calls } = stubTools(answer);
  const text = (await tools.watchlist_update.run({ watchlist_name: "AI hiring", keywords: ["llm jobs"], append: true, paused: false, refresh_hours: 24 })) as string;
  const put = calls.find((c) => c.method === "PUT")!;
  assert.deepEqual(put.data, { id: "w-ai", disable: false, fetchFreqInHours: 24, keywords: [{ keyword: "llm jobs" }], append: true });
  assert.equal(JSON.parse(text).app_url, "https://mentions.outx.ai/watchlist/ai-hiring");
});

test("watchlist_update grows a people watchlist and refuses what the type cannot take", async () => {
  const { tools, calls } = stubTools(answer);
  await tools.watchlist_update.run({ watchlist_name: "Founders", add_profiles: ["ellena"] });
  assert.deepEqual(calls.find((c) => c.method === "PUT")!.data, { id: "w-ppl", add_profiles: ["ellena"] });
  await rejectsWith(tools.watchlist_update.run({ watchlist_name: "Founders", labels: ["x"] }), "bad_input");
  await rejectsWith(tools.watchlist_update.run({ watchlist_name: "Reddit asks", objective: "x" }), "bad_input");
  await rejectsWith(tools.watchlist_update.run({ watchlist_name: "AI hiring", prompt: "new", name: "x" }), "bad_input");
  await rejectsWith(tools.watchlist_update.run({ watchlist_name: "AI hiring" }), "bad_input", /Nothing to change/);
});

test("watchlist_update refuses an empty keyword list; a blank name is no rename and alone changes nothing", async () => {
  const { tools, calls } = stubTools(answer);
  // An empty keyword list fails the schema, which answers bad_input before the tool runs.
  assert.equal((tools.watchlist_update.input.keywords as { safeParse: (v: unknown) => { success: boolean } }).safeParse([]).success, false);
  await rejectsWith(tools.watchlist_update.run({ watchlist_id: "w-ai", type: "keyword", name: "" }), "bad_input", /Nothing to change/);
  await rejectsWith(tools.watchlist_update.run({ watchlist_id: "w-ai", type: "keyword", name: "   " }), "bad_input", /Nothing to change/);
  assert.ok(!calls.some((c) => c.method === "PUT"), "nothing was sent");
  await tools.watchlist_update.run({ watchlist_id: "w-ai", type: "keyword", name: " ", paused: true });
  assert.deepEqual(calls.find((c) => c.method === "PUT")!.data, { id: "w-ai", disable: true });
});

test("a keyword the API could not save comes back as an error naming it", async () => {
  const { tools } = stubTools((call) =>
    call.method === "PUT"
      ? { id: "w-ai", results: [{ keyword: "ai jobs", success: true }, { keyword: "ml jobs", success: false, error: "limit" }] }
      : answer(call)
  );
  await rejectsWith(tools.watchlist_update.run({ watchlist_id: "w-ai", type: "keyword", keywords: ["ai jobs", "ml jobs"] }), "upstream_error", /ml jobs \(limit\)/);
});

test("watchlist_update warns that required or excluded words rewrite every keyword, and asks for a yes", () => {
  const { tools } = stubTools(answer);
  assert.match(tools.watchlist_update.description, /rewrites every keyword/);
  assert.match(tools.watchlist_update.description, /Confirm with the person before[^.]*required_keywords or excluded_keywords/);
});

test("watchlist_delete sends the id to the type's endpoint", async () => {
  const { tools, calls } = stubTools(answer);
  await tools.watchlist_delete.run({ watchlist_name: "Reddit asks" });
  assert.deepEqual(calls.at(-1), { method: "DELETE", path: "/api-reddit-watchlist", data: { id: "w-red" } });
});

test("watchlist_list adds the app link to every row and sends real filters", async () => {
  const { tools, calls } = stubTools(answer);
  const result = JSON.parse((await tools.watchlist_list.run({ type: ["keyword", "reddit"], paused: false })) as string) as {
    data: Array<{ app_url: string }>;
  };
  assert.deepEqual(calls[0].data, { type: "keyword,reddit", disabled: "false" });
  assert.equal(result.data[1].app_url, "https://mentions.outx.ai/watchlist/reddit/reddit-asks");
});

test("a prompt create sends no made-up retry key, only one the agent gives", async () => {
  const { tools, calls } = stubTools(answer);
  await tools.watchlist_create.run({ type: "keyword", prompt: "Founders asking for a listening tool" });
  await tools.watchlist_create.run({ type: "keyword", prompt: "Founders asking for a listening tool", idempotency_key: "mine" });
  assert.equal((calls[0].data as { idempotency_key?: string }).idempotency_key, undefined);
  assert.equal((calls[1].data as { idempotency_key?: string }).idempotency_key, "mine");
});

test("a rename answers with no app link, since the old slug no longer opens the list", async () => {
  const { tools } = stubTools(answer);
  const renamed = JSON.parse((await tools.watchlist_update.run({ watchlist_name: "AI hiring", name: "AI hiring 2" })) as string);
  assert.equal(renamed.app_url, undefined);
  const paused = JSON.parse((await tools.watchlist_update.run({ watchlist_name: "AI hiring", paused: true })) as string);
  assert.equal(paused.app_url, "https://mentions.outx.ai/watchlist/ai-hiring");
});
