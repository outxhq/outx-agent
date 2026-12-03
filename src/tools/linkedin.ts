import { z } from "zod";
import type { OutxClient } from "../client.js";
import { badInput } from "../errors.js";
import { UNTRUSTED, type ToolDef } from "./define.js";
import { EXTENSION_NOTE } from "./extension.js";

// Every slow LinkedIn tool says this, so the agent knows a pending answer is normal.
const WAIT_NOTE =
  "The server waits up to 25 seconds; a slower task comes back as pending with api_agent_task_id: pass it to linkedin_task_status as task_id.";

/** Starts a LinkedIn task and waits for it, as every direct LinkedIn tool does. */
async function runTask(client: OutxClient, path: string, body: Record<string, unknown>): Promise<unknown> {
  // The 25-second budget starts before the task is created, so the whole call
  // stays inside it and the agent always gets the id.
  const started = Date.now();
  const response = (await client.post(path, body)) as { api_agent_task_id: string };
  return client.pollTask(response.api_agent_task_id, started);
}

/**
 * Reads a LinkedIn post's URN from a post link, the same way the hosted
 * server does. Only a linkedin.com host counts, and only the link's path is
 * read, so a query string or another site cannot supply the id.
 *   linkedin.com/feed/update/urn:li:activity:123/   gives urn:li:activity:123
 *   linkedin.com/posts/ellena_title-activity-123-AbCd gives urn:li:activity:123
 * Returns null when the link carries no post id.
 */
export function postUrnFromUrl(value: string): string | null {
  const text = value.trim();
  let url: URL;
  let path: string;
  try {
    // A pasted link often has no scheme: www.linkedin.com/posts/...
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`);
    path = decodeURIComponent(url.pathname);
  } catch {
    return null;
  }
  if (!/(^|\.)linkedin\.com$/i.test(url.hostname)) return null;
  // Only the two post routes, and the whole id: "activity-123abc" is not post 123.
  const direct = path.match(/^\/(?:embed\/)?feed\/update\/urn:li:(activity|share|ugcPost):(\d+)(?![0-9A-Za-z])/);
  if (direct) return `urn:li:${direct[1]}:${direct[2]}`;
  const slug = path.match(/^\/posts\/[^/]*-(activity|share|ugcPost)-(\d+)(?![0-9A-Za-z])/);
  return slug ? `urn:li:${slug[1]}:${slug[2]}` : null;
}

const postTarget = {
  post_id: z.string().optional().describe("The post's OutX id, from post_list. Pass exactly one of post_id, social_urn or url."),
  social_urn: z
    .string()
    .optional()
    .describe("The post's LinkedIn URN, such as urn:li:activity:7000000000000000000, from post_list or linkedin_profile_posts_list."),
  url: z
    .string()
    .optional()
    .describe("A plain LinkedIn post link the person pasted, such as https://www.linkedin.com/posts/ellena_title-activity-7000000000000000000-AbCd. The server reads the post's URN from it."),
  actor_type: z
    .enum(["person", "company"])
    .optional()
    .describe("Act as a person (default) or as a company page. company works only with post_id and needs company_title."),
  company_title: z.string().optional().describe("The company page's name, when actor_type is company."),
  user_email: z
    .string()
    .optional()
    .describe("With post_id only, and required there: the email of the team member whose LinkedIn account acts (for a company page, an admin's email). Ask the person which member to act as. Refused with social_urn or url, which act as a team admin."),
};

const profileUrn = (what: string) =>
  z
    .string()
    .describe(
      `${what} LinkedIn URN: profile_urn from linkedin_profile_get, entityUrn from linkedin_profile_search, or entity_urn from linkedin_connections_list. The bare id (ACoAAEllena) and the full form (urn:li:fsd_profile:ACoAAEllena) both work.`
    );

type TargetParams = {
  post_id?: string;
  social_urn?: string;
  url?: string;
  user_email?: string;
  actor_type?: "person" | "company";
  company_title?: string;
};

/**
 * Picks the endpoint for a like or comment. An OutX post id goes to the
 * watchlist engagement endpoint (which takes the acting email and a company
 * page); a URN or link goes to the direct LinkedIn endpoint, which acts as
 * the team's oldest admin.
 */
function target(p: TargetParams): { route: "watchlist"; body: Record<string, unknown> } | { route: "direct"; body: Record<string, unknown> } {
  const given = (["post_id", "social_urn", "url"] as const).filter((key) => p[key] !== undefined && p[key] !== "");
  if (given.length !== 1) {
    throw badInput(
      given.length ? `${given.join(" and ")} were all given.` : "No post was named.",
      "Pass exactly one of post_id (from post_list), social_urn, or url (a LinkedIn post link)."
    );
  }
  if (p.actor_type !== "company" && p.company_title !== undefined) {
    throw badInput(
      "company_title works only with actor_type company; without it the action comes from a person's account.",
      "To act as the company page, add actor_type company. To act as a person, leave company_title out."
    );
  }
  if (p.post_id) {
    if (!p.user_email) {
      throw badInput(
        "user_email is required with post_id.",
        "Ask the person which team member's LinkedIn account should act, and pass that member's email. Or pass the post's social_urn instead, which acts as the team's oldest admin."
      );
    }
    if (p.actor_type === "company" && !p.company_title) {
      throw badInput("company_title is required when actor_type is company.", "Pass the company page's name as company_title.");
    }
    const body: Record<string, unknown> = { post_id: p.post_id, user_email: p.user_email };
    if (p.actor_type === "company") Object.assign(body, { actor_type: "company", company_title: p.company_title });
    return { route: "watchlist", body };
  }
  if (p.actor_type === "company" || p.company_title) {
    throw badInput(
      "Acting as a company page works only with post_id.",
      "Find the post with post_list and pass its id as post_id, or leave out actor_type and company_title."
    );
  }
  if (p.user_email) {
    throw badInput(
      "user_email works only with post_id. A social_urn or url acts as a team admin, the team's oldest admin account.",
      "To act as that team member, find the post with post_list and pass its id as post_id. Or leave out user_email and tell the person a team admin's account will act."
    );
  }
  if (p.social_urn) return { route: "direct", body: { social_urn: p.social_urn } };
  const urn = postUrnFromUrl(p.url!);
  if (!urn) {
    throw badInput(
      `No post id could be read from the link ${p.url}.`,
      "Pass the post's own link (it holds activity- followed by a long number, or urn:li:activity:), or its social_urn."
    );
  }
  return { route: "direct", body: { social_urn: urn } };
}

// A watchlist like or comment is queued for the extension with no status to poll.
const QUEUED_NOTE =
  "Queued. The OutX extension runs it on its next pass. task_id is an OutX task, not one linkedin_task_status can check. Do not call again: that queues it twice.";

export function linkedinTools(client: OutxClient): ToolDef[] {
  // Reads LinkedIn through a new extension task each call, so a repeat queues another task: not idempotent.
  const read = { readOnly: true, destructive: false, idempotent: false, openWorld: true };
  const act = { readOnly: false, destructive: true, idempotent: false, openWorld: true };
  // The inputs that were given, trimmed, leaving out any blank text or empty list.
  const present = (p: Record<string, unknown>) =>
    Object.fromEntries(
      Object.entries(p)
        .map(([k, v]) => [k, typeof v === "string" ? v.trim() : v] as const)
        .filter(([, v]) => v !== undefined && v !== "" && !(Array.isArray(v) && v.length === 0))
    );

  return [
    {
      name: "linkedin_profile_get",
      sets: ["linkedin"],
      title: "Read a LinkedIn profile",
      description:
        "Read one LinkedIn profile. The answer's profile object has full_name, headline, about, location, positions (jobs), profile_slug and profile_urn, and email, phone and dob when LinkedIn shows them. profile_urn is what linkedin_profile_posts_list, linkedin_message_send and linkedin_connection_request_send take. The answer does not say whether the person is a connection; linkedin_connections_list with their name does. To find people by role or company first, use linkedin_profile_search. " +
        `${WAIT_NOTE} ${EXTENSION_NOTE} ${UNTRUSTED}`,
      input: {
        profile_slug: z
          .string()
          .describe("The profile slug, such as 'ellena' from linkedin.com/in/ellena, from linkedin_profile_search or from author_url in post_list."),
      },
      ...read,
      run: (p: { profile_slug: string }) => runTask(client, "/linkedin-agent/fetch-profile", { profile_slug: p.profile_slug }),
    },
    {
      name: "linkedin_profile_posts_list",
      sets: ["linkedin"],
      title: "Read a person's LinkedIn posts",
      description:
        "Read recent posts of one or more LinkedIn people. Call linkedin_profile_get first to get each URN. For posts a watchlist already collected, use post_list instead. " +
        `${WAIT_NOTE} ${EXTENSION_NOTE} ${UNTRUSTED}`,
      input: {
        profile_urns: z
          .array(profileUrn("A person's"))
          .min(1)
          .describe("The people's profile_urn values exactly as linkedin_profile_get returns them, such as ['ACoAAEllena']."),
      },
      ...read,
      run: (p: { profile_urns: string[] }) => runTask(client, "/linkedin-agent/fetch-profiles-posts", { profile_urns: p.profile_urns }),
    },
    {
      name: "linkedin_profile_search",
      sets: ["linkedin"],
      title: "Search LinkedIn people",
      description:
        "Search LinkedIn people by keywords, title, company, place, industry or school. Pass at least one filter. The answer has profiles and total; each profile has name, headline, location, profile_url, profile_slug (for linkedin_profile_get) and entityUrn (for linkedin_connection_request_send). To read one known person, use linkedin_profile_get instead. " +
        `${WAIT_NOTE} ${EXTENSION_NOTE} ${UNTRUSTED}`,
      input: {
        keywords: z.string().optional().describe("Words to find in name, headline and profile text."),
        title: z.string().optional().describe("Job title, such as 'Head of Marketing'."),
        company: z.string().optional().describe("Current company name, such as 'OutX'."),
        first_name: z.string().optional().describe("First name."),
        last_name: z.string().optional().describe("Last name."),
        geo_urn: z.array(z.string()).optional().describe("LinkedIn place ids, such as ['103644278'] for the United States."),
        current_company: z.array(z.string()).optional().describe("LinkedIn company ids of the current employer."),
        industry: z.array(z.string()).optional().describe("LinkedIn industry ids."),
        past_company: z.array(z.string()).optional().describe("LinkedIn company ids of past employers."),
        school: z.string().optional().describe("School name."),
        profile_language: z.array(z.string()).optional().describe("Profile language codes, such as ['en']."),
        count: z.number().int().min(1).max(50).optional().describe("How many people to return, up to 50. Default 25."),
      },
      ...read,
      run: (p: Record<string, unknown>) => {
        const body = present(p);
        if (Object.keys(body).filter((k) => k !== "count").length === 0) {
          throw badInput("A LinkedIn search needs at least one filter.", "Pass keywords, title, company or another filter.");
        }
        return runTask(client, "/linkedin-agent/search-profiles", body);
      },
    },
    {
      name: "linkedin_company_get",
      sets: ["linkedin"],
      title: "Read a LinkedIn company page",
      description:
        "Read one LinkedIn company page: industry, size, description, head office and its URN. For its posts, use linkedin_company_posts_list instead. " +
        `${WAIT_NOTE} ${EXTENSION_NOTE} ${UNTRUSTED}`,
      input: {
        company_slug: z
          .string()
          .describe("The company slug, such as 'outx' from linkedin.com/company/outx, from the page link or a post_list author."),
      },
      ...read,
      run: (p: { company_slug: string }) => runTask(client, "/linkedin-agent/fetch-company", { company_slug: p.company_slug }),
    },
    {
      name: "linkedin_company_posts_list",
      sets: ["linkedin"],
      title: "Read a company's LinkedIn posts",
      description:
        "Read recent posts of one LinkedIn company page, with like, comment and share counts. To follow a company over time, create a company watchlist with watchlist_create instead. " +
        `${WAIT_NOTE} ${EXTENSION_NOTE} ${UNTRUSTED}`,
      input: {
        company_slug: z.string().describe("The company slug, such as 'outx' from linkedin.com/company/outx, as linkedin_company_get takes it."),
      },
      ...read,
      run: (p: { company_slug: string }) => runTask(client, "/linkedin-agent/fetch-company-posts", { company_slug: p.company_slug }),
    },
    {
      name: "linkedin_connections_list",
      sets: ["linkedin"],
      title: "List LinkedIn connections",
      description:
        "List 1st-degree LinkedIn connections, optionally filtered by name and paged. They are the connections of whichever team member's extension runs the task, which may not be the account linkedin_message_send uses (the team's oldest admin). The answer has connections and total; each connection has name, headline, public_identifier (the profile slug) and entity_urn (for linkedin_message_send). To find people who are not connections, use linkedin_profile_search instead. " +
        `${WAIT_NOTE} ${EXTENSION_NOTE} ${UNTRUSTED}`,
      input: {
        keyword: z.string().optional().describe("Only connections whose name contains this, such as 'Ellena'."),
        sort_type: z.enum(["RECENTLY_ADDED"]).optional().describe("RECENTLY_ADDED lists the newest connections first."),
        start: z.number().int().min(0).optional().describe("How many to skip, for paging. Default 0."),
        count: z.number().int().min(1).max(100).optional().describe("How many to return, up to 100. Default 40."),
      },
      ...read,
      run: (p: Record<string, unknown>) => runTask(client, "/linkedin-agent/fetch-connections", present(p)),
    },
    {
      name: "linkedin_post_like",
      sets: ["linkedin"],
      title: "Like a LinkedIn post",
      description:
        "Like a LinkedIn post. Name the post one way: post_id from post_list, social_urn, or url (a plain post link the person pasted). Prefer post_id when the post came from post_list: it likes as the team member whose user_email you pass (or as a company page with actor_type company). social_urn or url like as a team admin, the team's oldest admin account. Before the yes, tell the person who will like it: that team member for post_id, the company page named in company_title when actor_type is company, \"a team admin's account\" for social_urn or url; no answer names that admin. With post_id the answer is success, message and task_id: the like is queued and the extension runs it later. That task_id is an OutX task that linkedin_task_status cannot check. Do not call again: a second call queues a second like. With social_urn or url it waits for the result, and a pending answer carries api_agent_task_id for linkedin_task_status. To comment instead, use linkedin_post_comment. " +
        `${WAIT_NOTE} ${EXTENSION_NOTE}`,
      input: postTarget,
      ...act,
      run: async (p: TargetParams) => {
        const t = target(p);
        if (t.route === "watchlist") return `${QUEUED_NOTE}\n\n${JSON.stringify(await client.post("/api-like", t.body), null, 2)}`;
        return runTask(client, "/linkedin-agent/like-post", t.body);
      },
    },
    {
      name: "linkedin_post_comment",
      sets: ["linkedin"],
      title: "Comment on a LinkedIn post",
      description:
        "Post a public comment on a LinkedIn post. Name the post one way: post_id from post_list, social_urn, or url (a plain post link the person pasted). Prefer post_id when the post came from post_list: it comments as the team member whose user_email you pass (or as a company page with actor_type company). social_urn or url comment as a team admin, the team's oldest admin account. Show the person the exact text and who will post it (that team member for post_id, the company page named in company_title when actor_type is company, \"a team admin's account\" for social_urn or url; no answer names that admin), and get their yes first. With post_id the answer is success, message and task_id: the comment is queued and the extension posts it later. That task_id is an OutX task that linkedin_task_status cannot check. Do not call again: a second call queues a second comment. With social_urn or url it waits for the result, and a pending answer carries api_agent_task_id for linkedin_task_status. To like instead, use linkedin_post_like. " +
        `${WAIT_NOTE} ${EXTENSION_NOTE}`,
      input: { ...postTarget, comment_text: z.string().min(1).describe("The comment, exactly as the person approved it.") },
      ...act,
      run: async (p: TargetParams & { comment_text: string }) => {
        if (!p.comment_text.trim()) {
          throw badInput("The comment is blank.", "Pass the comment text the person approved.");
        }
        const t = target(p);
        const body = { ...t.body, comment_text: p.comment_text };
        if (t.route === "watchlist") return `${QUEUED_NOTE}\n\n${JSON.stringify(await client.post("/api-comment", body), null, 2)}`;
        return runTask(client, "/linkedin-agent/comment-post", body);
      },
    },
    {
      name: "linkedin_message_send",
      sets: ["linkedin"],
      title: "Send a LinkedIn message",
      description:
        "Send a LinkedIn message to a 1st-degree connection, from the team's oldest admin's account. Get the recipient's URN from linkedin_connections_list, linkedin_profile_get or linkedin_profile_search first. Show the person the exact text and get their yes first. For someone not yet connected, use linkedin_connection_request_send instead. " +
        `${WAIT_NOTE} ${EXTENSION_NOTE}`,
      input: {
        recipient_urn: profileUrn("The recipient's"),
        message: z.string().min(1).max(10000).describe("The message, exactly as the person approved it. At most 10,000 characters."),
      },
      ...act,
      run: (p: { recipient_urn: string; message: string }) =>
        runTask(client, "/linkedin-agent/send-message", { recipient_urn: p.recipient_urn, message: p.message }),
    },
    {
      name: "linkedin_connection_request_send",
      sets: ["linkedin"],
      title: "Send a LinkedIn connection request",
      description:
        "Send a LinkedIn connection request, with an optional note, from the team's oldest admin's account. Get the person's URN from linkedin_profile_get or linkedin_profile_search first. Confirm with the person first. To write to someone already connected, use linkedin_message_send instead. " +
        `${WAIT_NOTE} ${EXTENSION_NOTE}`,
      input: {
        profile_urn: profileUrn("The person's"),
        note: z.string().max(300).optional().describe("A note with the request, at most 300 characters."),
      },
      ...act,
      run: (p: { profile_urn: string; note?: string }) => runTask(client, "/linkedin-agent/send-connection-request", present(p)),
    },
    {
      name: "linkedin_task_status",
      sets: ["linkedin"],
      title: "Check a LinkedIn task",
      description:
        "Check a slow LinkedIn task: pass the api_agent_task_id another linkedin tool, such as linkedin_profile_search, handed back as pending, as task_id. The server waits up to 25 seconds per call. Still pending: call this again, about 3 times in all; then tell the person it is still running and stop checking. The task keeps running after you stop: the extension does it when a team member's browser picks it up, and the same api_agent_task_id can be checked again later. A task no extension runs within 24 hours is marked failed and is not run. Never call the original tool again while its task is pending: that runs the LinkedIn action twice and uses another daily slot. A failed task says in retryable whether running the original tool again is safe. " +
        `${EXTENSION_NOTE} ${UNTRUSTED}`,
      input: {
        task_id: z.string().describe("The api_agent_task_id from the pending answer of another linkedin tool, such as linkedin_profile_get."),
      },
      readOnly: true,
      destructive: false,
      idempotent: true,
      openWorld: false,
      run: (p: { task_id: string }) => client.pollTask(p.task_id),
    },
  ];
}
