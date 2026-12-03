import { z } from "zod";
import type { OutxClient } from "../client.js";
import { badInput } from "../errors.js";
import { UNTRUSTED, type ToolDef } from "./define.js";
import { findWatchlist } from "./watchlists.js";

const SENIORITY = ["Entry Level", "Manager", "Senior", "Director", "VP", "CXO/Founder"] as const;

/**
 * One line saying which intent labels the watchlist opens on and which ones
 * actually filtered this response, so the agent can tell "no posts" apart from
 * "no posts under this filter" without reading the whole envelope.
 */
function labelSummary(result: unknown): string {
  const envelope = result as { default_labels?: unknown; applied_labels?: unknown };
  const defaults = Array.isArray(envelope?.default_labels) ? (envelope.default_labels as string[]) : null;
  const applied = Array.isArray(envelope?.applied_labels) ? (envelope.applied_labels as string[]) : null;

  // People and company watchlists carry no labels, so the fields can be absent.
  if (defaults === null && applied === null) return "";

  const defaultsText =
    defaults && defaults.length > 0 ? defaults.join(", ") : "none (this watchlist has no default labels)";
  const appliedText =
    applied && applied.length > 0 ? applied.join(", ") : "none (no label filter, every post in range returned)";

  return `Default labels: ${defaultsText}. Applied labels: ${appliedText}.\n\n`;
}

/** The plain LinkedIn link of a post, from its URN, so the agent can show it or pass it on. */
export function postUrl(socialUrn: unknown): string | null {
  return typeof socialUrn === "string" && socialUrn.startsWith("urn:li:")
    ? `https://www.linkedin.com/feed/update/${socialUrn}/`
    : null;
}

/** Query values as the API reads them: lists comma-separated, numbers and yes or no as text. */
function toQuery(params: Record<string, unknown>, names: Record<string, string>): Record<string, string> {
  const query: Record<string, string> = {};
  for (const [input, apiName] of Object.entries(names)) {
    const value = params[input];
    if (value === undefined || value === "") continue;
    query[apiName] = Array.isArray(value) ? value.join(",") : String(value);
  }
  return query;
}

const POST_FILTERS: Record<string, string> = {
  search_term: "search_term",
  sort_by: "sort_by",
  start_date: "start_date",
  end_date: "end_date",
  lang: "lang",
  post_type: "post_type",
  labels: "labels",
  people_slug: "people_slug",
  company_slug: "company_slug",
  linkedin_post_slug: "linkedin_post_slug",
  seniority_level: "seniority_level",
  relevance_level: "relevance_level",
  page: "page",
  page_size: "page_size",
  trending: "trending",
  saved: "is_saved",
  interacted: "interacted",
};

type Ref = { watchlist_id?: string; watchlist_name?: string };

export function postTools(client: OutxClient): ToolDef[] {
  const READ = { readOnly: true, destructive: false, idempotent: true, openWorld: false };
  return [
    {
      name: "post_list",
      sets: ["mentions"],
      title: "List collected posts",
      description:
        "List posts the team's watchlists collected, 20 per page unless page_size says otherwise. Name a watchlist by watchlist_id or watchlist_name, from watchlist_list, or leave both out for every LinkedIn watchlist. Reddit posts need a watchlist named, and labels default needs one watchlist. The answer has data (the posts) and count (every post that matches, up to 10,000): another page exists while page times page_size is below count. Each LinkedIn post has id (post_id for linkedin_post_like and linkedin_post_comment), post_url (its LinkedIn link), social_urn, content (the text), author_name, author_headline, author_url, posted_at, likes_count, comments_count, shares_count, seniority_level, tags, verdict and verdict_reason. author_url is a bare slug, not a link: a person's profile slug for linkedin_profile_get, or for a post by a company page, the company's slug for linkedin_company_get. The answer does not mark which; posts on a company watchlist are by company pages. A Reddit post has reddit_url instead of post_url and social_urn, an empty author_url, and its votes in likes_count. For posts of someone no watchlist tracks, use linkedin_profile_posts_list instead. " +
        UNTRUSTED,
      input: {
        watchlist_id: z.string().optional().describe("The watchlist's id, from watchlist_list. Leave out, with watchlist_name, for every LinkedIn watchlist."),
        watchlist_name: z
          .string()
          .optional()
          .describe("The watchlist's exact name, from watchlist_list, instead of its id. An unknown or shared name returns an error that says how to fix it."),
        search_term: z.string().optional().describe("Only posts containing this text."),
        sort_by: z
          .enum(["recent", "popular_first", "engagement", "relevance_first"])
          .optional()
          .describe(
            "Order. recent: newest first (the default). popular_first: most likes first. engagement: the same order as popular_first. relevance_first: Reddit watchlists only, closest to the watchlist's objective first, with older posts weighted down. On a Reddit watchlist popular_first and engagement also sort by relevance, and on a LinkedIn watchlist relevance_first is refused."
          ),
        page: z.number().int().min(1).optional().describe("Page number, from 1."),
        page_size: z.number().int().min(1).max(100).optional().describe("Posts per page, 1 to 100. Default 20."),
        start_date: z.string().optional().describe("Only posts after this date, such as 2026-12-01."),
        end_date: z.string().optional().describe("Only posts before this date."),
        seniority_level: z
          .array(z.enum(SENIORITY))
          .optional()
          .describe(
            "Only authors at these levels, read from each author's headline by AI. CXO/Founder is one level: it covers founders and every chief officer (CEO, CTO, CFO and so on), founders or not."
          ),
        relevance_level: z.array(z.enum(["high", "medium", "low"])).optional().describe("Only posts this close to the watchlist's objective."),
        trending: z.boolean().optional().describe("true for trending posts only."),
        saved: z.boolean().optional().describe("true for posts the team saved only."),
        interacted: z.boolean().optional().describe("true for posts the team liked or commented on only."),
        lang: z.string().optional().describe("Language code, such as en."),
        post_type: z.string().optional().describe("Only this post type."),
        labels: z
          .string()
          .optional()
          .describe(
            "Intent labels, comma separated. default means the watchlist's default labels, the view the app opens on, and needs one watchlist named. Leave out for every post."
          ),
        people_slug: z.string().optional().describe("Only posts by this LinkedIn profile slug, as author_url in an earlier post_list answer gives it."),
        company_slug: z.string().optional().describe("Only posts by this LinkedIn company slug, as linkedin_company_get takes it."),
        linkedin_post_slug: z.string().optional().describe("One post, by its LinkedIn slug."),
      },
      ...READ,
      run: async (params: Record<string, unknown> & Ref) => {
        // A blank name or id is a mistake, not a request for every watchlist.
        for (const key of ["watchlist_name", "watchlist_id"] as const) {
          if (params[key] !== undefined && !String(params[key]).trim()) {
            throw badInput(`${key} is blank.`, "Pass a watchlist_id or watchlist_name from watchlist_list, or leave both out for every LinkedIn watchlist.");
          }
        }
        const query = toQuery(params, POST_FILTERS);
        // No watchlist named means every watchlist of the team: the API answers
        // that when watchlist_id is left out.
        if (params.watchlist_name) query.watchlist_id = (await findWatchlist(client, params)).id;
        else if (params.watchlist_id) query.watchlist_id = params.watchlist_id;

        // Posts pass through unchanged, so `verdict` and `verdict_reason` reach
        // the agent exactly as the API sends them; post_url is added.
        const result = (await client.get("/api-posts", query)) as { data?: Array<Record<string, unknown>> };
        const data = Array.isArray(result?.data)
          ? result.data.map((post) => {
              const url = postUrl(post.social_urn);
              return url ? { ...post, post_url: url } : post;
            })
          : result?.data;
        const lead = labelSummary(result);
        return lead + JSON.stringify({ ...result, data }, null, 2);
      },
    },

    {
      name: "post_interactions_list",
      sets: ["mentions"],
      title: "List likes and comments",
      description:
        "List the likes and comments on one watchlist's posts, with like and comment totals and a 7-day chart. Name the watchlist by watchlist_id or watchlist_name, from watchlist_list. For the posts themselves, use post_list instead. " +
        UNTRUSTED,
      input: {
        watchlist_id: z.string().optional().describe("The watchlist's id, from watchlist_list. Pass this or watchlist_name."),
        watchlist_name: z
          .string()
          .optional()
          .describe("The watchlist's exact name, from watchlist_list, instead of its id. An unknown or shared name returns an error that says how to fix it."),
        interaction_type: z.enum(["like", "comment"]).optional().describe("Only likes or only comments."),
        actor_ids: z
          .array(z.string())
          .optional()
          .describe("Only these people or companies, by the actor ids earlier post_interactions_list answers carry."),
        page: z.number().int().min(1).optional().describe("Page number, from 1."),
        page_size: z.number().int().min(1).max(100).optional().describe("Results per page, 1 to 100. Default 20."),
      },
      ...READ,
      run: async (params: Record<string, unknown> & Ref) => {
        // An id alone is used as is; a name, both or neither go through findWatchlist.
        const id = params.watchlist_id && !params.watchlist_name ? params.watchlist_id : (await findWatchlist(client, params)).id;
        const query = toQuery(params, { interaction_type: "interaction_type", actor_ids: "actor_ids", page: "page", page_size: "page_size" });
        return client.get("/api-interactions", { watchlist_id: id, ...query });
      },
    },
  ];
}
