import { test } from "node:test";
import assert from "node:assert/strict";
import { ToolError } from "../src/errors.js";
import { postUrnFromUrl } from "../src/tools/linkedin.js";
import { stubTools, type Call } from "./helpers.js";

const answer = (call: Call) =>
  call.path.startsWith("/linkedin-agent/") ? { api_agent_task_id: "t-1" } : { success: true, task_id: "e-1" };

const badInput = (pattern: RegExp) => (err: unknown) => {
  assert.ok(err instanceof ToolError, String(err));
  assert.equal(err.code, "bad_input");
  assert.match(`${err.message} ${err.fix}`, pattern);
  return true;
};

test("a post link gives its URN; a link with no post id gives none", () => {
  assert.equal(
    postUrnFromUrl("https://www.linkedin.com/posts/ellena_some-title-activity-7271234567890123456-AbCd?utm_source=share"),
    "urn:li:activity:7271234567890123456"
  );
  assert.equal(
    postUrnFromUrl("https://www.linkedin.com/feed/update/urn%3Ali%3Aactivity%3A7271234567890123456/"),
    "urn:li:activity:7271234567890123456"
  );
  assert.equal(postUrnFromUrl("https://www.linkedin.com/feed/update/urn:li:ugcPost:7271234567890123456"), "urn:li:ugcPost:7271234567890123456");
  assert.equal(postUrnFromUrl("https://www.linkedin.com/in/ellena/"), null);
  assert.equal(postUrnFromUrl("https://example.com/posts/x-activity-7271234567890123456-a"), null);
  assert.equal(postUrnFromUrl("www.linkedin.com/posts/ellena_title-activity-7271234567890123456-AbCd"), "urn:li:activity:7271234567890123456");
});

test("a link that only mentions linkedin.com, or carries the id in its query, gives no URN", () => {
  assert.equal(postUrnFromUrl("https://example.com/?next=linkedin.com/posts/ellena_x-activity-7271234567890123456-a"), null);
  assert.equal(postUrnFromUrl("https://example.com/linkedin.com/feed/update/urn:li:activity:7271234567890123456"), null);
  assert.equal(postUrnFromUrl("https://www.linkedin.com/feed/?highlight=urn:li:activity:7271234567890123456"), null);
  assert.equal(postUrnFromUrl("https://notlinkedin.com/feed/update/urn:li:activity:7271234567890123456"), null);
});

test("user_email without post_id is refused, not dropped", async () => {
  const { tools, calls } = stubTools(answer);
  await assert.rejects(
    tools.linkedin_post_like.run({ social_urn: "urn:li:activity:1", user_email: "ellena@outx.ai" }),
    badInput(/user_email/)
  );
  await assert.rejects(
    tools.linkedin_post_comment.run({ url: "https://www.linkedin.com/feed/update/urn:li:activity:1/", user_email: "ellena@outx.ai", comment_text: "hi" }),
    badInput(/user_email/)
  );
  assert.equal(calls.length, 0);
});

test("a queued like or comment does not send the agent to post_list to confirm it", async () => {
  const { tools } = stubTools(answer);
  const text = (await tools.linkedin_post_like.run({ post_id: "p1", user_email: "ellena@outx.ai" })) as string;
  assert.match(text, /^Queued\./);
  assert.doesNotMatch(text, /post_list|interacted/);
  assert.match(text, /Do not call again/);
});

test("blank text and empty lists do not count as search filters, and text is trimmed", async () => {
  const { tools, calls } = stubTools(answer);
  await assert.rejects(async () => tools.linkedin_profile_search.run({ keywords: "   ", geo_urn: [], count: 5 }), badInput(/at least one filter/));
  assert.equal(calls.length, 0);
  await tools.linkedin_profile_search.run({ title: "  Head of Marketing ", industry: [], company: "" });
  assert.deepEqual(calls[0].data, { title: "Head of Marketing" });
});

test("linkedin_post_like with a link likes by URN in one call and waits for the task", async () => {
  const { tools, calls } = stubTools(answer);
  const result = await tools.linkedin_post_like.run({
    url: "https://www.linkedin.com/posts/ellena_title-activity-7271234567890123456-AbCd",
  });
  assert.deepEqual(calls, [
    { method: "POST", path: "/linkedin-agent/like-post", data: { social_urn: "urn:li:activity:7271234567890123456" } },
  ]);
  assert.deepEqual(result, { polled: "t-1" });
});

test("linkedin_post_like with an OutX post id goes through the watchlist endpoint with the email", async () => {
  const { tools, calls } = stubTools(answer);
  await tools.linkedin_post_like.run({ post_id: "p1", user_email: "ellena@outx.ai", actor_type: "person" });
  await tools.linkedin_post_like.run({
    post_id: "p1",
    user_email: "ellena@outx.ai",
    actor_type: "company",
    company_title: "OutX",
  });
  assert.deepEqual(calls[0], { method: "POST", path: "/api-like", data: { post_id: "p1", user_email: "ellena@outx.ai" } });
  assert.deepEqual(calls[1].data, { post_id: "p1", user_email: "ellena@outx.ai", actor_type: "company", company_title: "OutX" });
});

test("linkedin_post_comment sends the text on each route", async () => {
  const { tools, calls } = stubTools(answer);
  await tools.linkedin_post_comment.run({ social_urn: "urn:li:activity:1", comment_text: "Nice work" });
  await tools.linkedin_post_comment.run({ post_id: "p1", user_email: "ellena@outx.ai", comment_text: "Nice work" });
  assert.deepEqual(calls[0], {
    method: "POST",
    path: "/linkedin-agent/comment-post",
    data: { social_urn: "urn:li:activity:1", comment_text: "Nice work" },
  });
  assert.deepEqual(calls[1].data, { post_id: "p1", user_email: "ellena@outx.ai", comment_text: "Nice work" });
});

test("like and comment refuse a wrong post target before any API call", async () => {
  const { tools, calls } = stubTools(answer);
  await assert.rejects(tools.linkedin_post_like.run({}), badInput(/exactly one of post_id/));
  await assert.rejects(tools.linkedin_post_like.run({ post_id: "p1", social_urn: "urn:li:activity:1" }), badInput(/post_id and social_urn/));
  await assert.rejects(tools.linkedin_post_like.run({ post_id: "p1" }), badInput(/user_email is required/));
  await assert.rejects(
    tools.linkedin_post_like.run({ post_id: "p1", user_email: "ellena@outx.ai", actor_type: "company" }),
    badInput(/company_title/)
  );
  await assert.rejects(tools.linkedin_post_like.run({ social_urn: "urn:li:activity:1", actor_type: "company" }), badInput(/only with post_id/));
  await assert.rejects(
    tools.linkedin_post_comment.run({ url: "https://www.linkedin.com/in/ellena", comment_text: "hi" }),
    badInput(/No post id could be read/)
  );
  assert.equal(calls.length, 0);
});

test("linkedin_task_status waits on the task it is given", async () => {
  const { tools } = stubTools();
  assert.deepEqual(await tools.linkedin_task_status.run({ task_id: "t-9" }), { polled: "t-9" });
});

test("a LinkedIn tool starts the 25-second wait before it creates the task", async () => {
  const { tools, polls } = stubTools(answer);
  const before = Date.now();
  await tools.linkedin_profile_get.run({ profile_slug: "ellena" });
  assert.equal(polls[0].taskId, "t-1");
  assert.equal(typeof polls[0].startedAt, "number");
  assert.ok(polls[0].startedAt! >= before && polls[0].startedAt! <= Date.now());
});

test("only the two post routes count, and only a whole post id", () => {
  assert.equal(postUrnFromUrl("https://www.linkedin.com/in/ellena/urn:li:activity:7271234567890123456"), null);
  assert.equal(postUrnFromUrl("https://www.linkedin.com/posts/ellena_title-activity-7271234567890123456abc-AbCd"), null);
  assert.equal(postUrnFromUrl("https://www.linkedin.com/feed/update/urn:li:activity:7271234567890123456abc/"), null);
  assert.equal(
    postUrnFromUrl("https://www.linkedin.com/posts/ellena_urn:li:activity:1111111111111111111-activity-7271234567890123456-AbCd"),
    "urn:li:activity:7271234567890123456"
  );
  assert.equal(postUrnFromUrl("https://www.linkedin.com/embed/feed/update/urn:li:share:7271234567890123456"), "urn:li:share:7271234567890123456");
});

test("company_title without actor_type company, and a blank comment, are refused", async () => {
  const { tools, calls } = stubTools(answer);
  await assert.rejects(
    async () => tools.linkedin_post_like.run({ post_id: "p1", user_email: "ellena@outx.ai", company_title: "OutX" }),
    badInput(/company_title works only with actor_type company/)
  );
  await assert.rejects(
    async () => tools.linkedin_post_comment.run({ post_id: "p1", user_email: "ellena@outx.ai", comment_text: "   " }),
    badInput(/comment is blank/)
  );
  assert.equal(calls.length, 0);
});
