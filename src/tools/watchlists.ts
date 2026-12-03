import { createHash } from "node:crypto";
import { z } from "zod";
import type { OutxClient } from "../client.js";
import { ToolError, badInput } from "../errors.js";
import type { ToolDef } from "./define.js";
import { EXTENSION_NOTE } from "./extension.js";

export const WATCHLIST_TYPES = ["keyword", "reddit", "people", "company"] as const;
export type WatchlistType = (typeof WATCHLIST_TYPES)[number];

const ENDPOINT: Record<WatchlistType, string> = {
  keyword: "/api-keyword-watchlist",
  reddit: "/api-reddit-watchlist",
  people: "/api-people-watchlist",
  company: "/api-company-watchlist",
};

const APP = "https://mentions.outx.ai";

/** The page that opens one watchlist in the OutX app, or null without a slug. */
export function appUrl(type: string, slug: unknown): string | null {
  if (typeof slug !== "string" || !slug) return null;
  return `${APP}/watchlist/${type === "reddit" ? "reddit/" : ""}${encodeURIComponent(slug)}`;
}

const PLAN_LIMITS =
  "The team's plan sets the fastest refresh and the most keywords per watchlist: every 12 hours and 10 keywords on Free, every 24 hours and 10 keywords on Pro, every 24 hours and 20 keywords on Growth, every 12 hours and 20 keywords on Expert, no limit on Ultimate. A faster refresh or more keywords than the plan allows returns plan_limit.";

// The refresh choices the API accepts, in hours.
const refreshHours = z
  .union([z.literal(1), z.literal(3), z.literal(6), z.literal(12), z.literal(24), z.literal(48), z.literal(72)])
  .optional()
  .describe(`How often to look for new posts, in hours. Default 12 (24 for Reddit), or the plan's fastest refresh when that is slower. ${PLAN_LIMITS}`);

// A label (intent category) is a bare name, or an object whose `default` flag
// says whether the feed opens on it. `key` is what watchlist_get returns, so a
// label read back can be sent back unchanged.
const labelSchema = z.union([
  z.string(),
  z.object({
    name: z.string().optional().describe("Label name."),
    key: z.string().optional().describe("Same as name; the field watchlist_get returns, so a label can be sent back unchanged."),
    description: z.string().optional().describe("What this label means."),
    default: z.boolean().optional().describe("Show this label in the feed by default. At most 2 labels may be true."),
  }),
]);
type LabelParam = z.infer<typeof labelSchema>;

const keywordList = (what: string) => z.array(z.string()).optional().describe(what);
const memberList = (what: string) => z.array(z.string()).min(1).max(200).optional().describe(what);

const watchlistId = z.string().optional().describe("The watchlist's id, from watchlist_list. Pass this or watchlist_name.");
const watchlistName = z
  .string()
  .optional()
  .describe("The watchlist's exact name, from watchlist_list, instead of its id. An unknown or shared name returns an error that says how to fix it.");
const watchlistType = z
  .enum(WATCHLIST_TYPES)
  .optional()
  .describe("The watchlist's kind, from watchlist_list. Optional: the server looks it up when it is left out.");

// Which inputs belong to which watchlist types. An input sent to a type that
// does not use it is refused, so the agent never believes it took effect.
const KIND_FIELDS: Record<string, readonly WatchlistType[]> = {
  keywords: ["keyword", "reddit"],
  required_keywords: ["keyword", "reddit"],
  excluded_keywords: ["keyword", "reddit"],
  prompt: ["keyword", "reddit"],
  labels: ["keyword", "reddit"],
  append: ["keyword", "reddit"],
  profiles: ["people"],
  add_profiles: ["people"],
  remove_profiles: ["people"],
  companies: ["company"],
  add_companies: ["company"],
  remove_companies: ["company"],
};

function onlyFor(type: WatchlistType, params: Record<string, unknown>, fields: Record<string, readonly WatchlistType[]>): void {
  const wrong = Object.keys(fields).filter((key) => params[key] !== undefined && !fields[key].includes(type));
  if (wrong.length) {
    throw badInput(
      `${wrong.join(", ")} ${wrong.length === 1 ? "does" : "do"} not apply to a ${type} watchlist.`,
      `Leave out ${wrong.join(", ")}. ${wrong.map((key) => `${key} is for ${fields[key].join(" and ")} watchlists`).join("; ")}.`
    );
  }
}

/** A bare label name becomes { name }, the object the API stores. */
const toApiLabels = (labels: LabelParam[]) => labels.map((l) => (typeof l === "string" ? { name: l } : l));

function keywordEntries(keywords: string[], required?: string[], excluded?: string[]) {
  return keywords.map((keyword) => ({
    keyword,
    ...(required ? { required_keywords: required } : {}),
    ...(excluded ? { excluded_keywords: excluded } : {}),
  }));
}

type Summary = { id: string; type: WatchlistType; name?: string; slug?: string };
export type WatchlistRef = { watchlist_id?: string; watchlist_name?: string; type?: WatchlistType };

/**
 * The id and type of the watchlist a call names, by id or by name. One call
 * to the list endpoint when the type or the id is not known yet. An unknown or
 * shared name is an error with a fix.
 */
export async function findWatchlist(client: OutxClient, ref: WatchlistRef): Promise<Summary> {
  const id = ref.watchlist_id?.trim();
  const name = ref.watchlist_name?.trim();
  if (id && name) {
    throw badInput("Pass watchlist_id or watchlist_name, not both.", "Send only one of the two and call again.");
  }
  if (!id && !name) {
    throw badInput("This tool needs a watchlist.", "Pass watchlist_id or watchlist_name. Call watchlist_list to see both.");
  }
  if (id && ref.type) return { id, type: ref.type };

  const list = (await client.get("/api-watchlists", ref.type ? { type: ref.type } : undefined)) as { data?: Summary[] };
  const rows = Array.isArray(list?.data) ? list.data : [];
  if (id) {
    const found = rows.find((w) => w.id === id);
    if (!found) {
      throw new ToolError("not_found", `No watchlist with id ${id} on this team.`, "Call watchlist_list to get a current id.");
    }
    return found;
  }
  const wanted = name!.toLowerCase();
  const matches = rows.filter((w) => (w.name ?? "").trim().toLowerCase() === wanted);
  if (matches.length === 0) {
    throw new ToolError(
      "not_found",
      `No watchlist named "${name}" on this team.`,
      "Call watchlist_list to see the exact names, then call again with one of them or its id."
    );
  }
  if (matches.length > 1) {
    throw badInput(
      `${matches.length} watchlists are named "${name}": ${matches.map((w) => `${w.id} (${w.type})`).join(", ")}.`,
      "Ask the person which one they mean, then call again with its watchlist_id."
    );
  }
  return matches[0];
}

/** Which of objective and labels the server is still generating for a new keyword-mode list. */
function generatedSummary(result: unknown): string {
  const generated = (result as { generated?: { objective?: boolean; labels?: boolean } })?.generated;
  const pending = [generated?.objective && "objective", generated?.labels && "intent labels"].filter(Boolean);
  if (pending.length === 0) return "";
  return (
    `The server is generating the ${pending.join(" and ")} for this watchlist in the background. ` +
    "Relevance scoring is not final until that finishes. Supplying your own objective on create gives a sharper feed."
  );
}

/** What a people or company member change did. */
function memberChangeSummary(result: unknown): string {
  const body = result as { added?: number; removed?: number; profiles_count?: number; companies_count?: number; skipped?: unknown };
  if (body?.added === undefined && body?.removed === undefined) return "";
  const total =
    body.profiles_count !== undefined
      ? `, ${body.profiles_count} profiles now tracked`
      : body.companies_count !== undefined
        ? `, ${body.companies_count} companies now tracked`
        : "";
  const skipped = Array.isArray(body.skipped) ? (body.skipped as string[]) : [];
  const skippedText =
    skipped.length > 0
      ? ` Skipped ${skipped.length} (already in the list, not in the list to remove, or not a readable LinkedIn URL, slug or URN): ${skipped.join(", ")}.`
      : "";
  return `Added ${body.added ?? 0}, removed ${body.removed ?? 0}${total}.${skippedText}`;
}

/** Adds app_url next to the watchlist's own fields. */
function withAppUrl(result: unknown, type: WatchlistType, slug?: unknown): unknown {
  if (!result || typeof result !== "object" || Array.isArray(result)) return result;
  const row = result as Record<string, unknown>;
  const url = appUrl(type, row.slug ?? slug);
  return url ? { ...row, app_url: url } : row;
}

/** An optional plain line for the agent, then the data as JSON. */
const answer = (data: unknown, lead = "") => (lead ? `${lead}\n\n` : "") + JSON.stringify(data, null, 2);

type TrackedKeyword = {
  primary_keyword: string;
  required_keywords?: string[] | null;
  excluded_keywords?: string[] | null;
  include_all_required?: boolean | null;
};

export function watchlistTools(client: OutxClient): ToolDef[] {
  const READ = { readOnly: true, destructive: false, idempotent: true, openWorld: false };
  const WRITE = { readOnly: false, destructive: false, idempotent: false, openWorld: false };
  const ref = { watchlist_id: watchlistId, watchlist_name: watchlistName, type: watchlistType };

  return [
    {
      name: "watchlist_list",
      sets: ["mentions"],
      title: "List watchlists",
      description:
        "List every watchlist on the team, of all four kinds: keyword, reddit, people and company. Call it before watchlist_create so you reuse or extend a list instead of making a near-duplicate. Each row has id and name (for watchlist_get, watchlist_update, watchlist_delete, post_list and post_interactions_list), type, disabled (paused), default_labels on keyword and reddit lists, and app_url to open it in the app. To read one list's keywords or members, use watchlist_get instead.",
      input: {
        type: z.array(z.enum(WATCHLIST_TYPES)).optional().describe("Only these kinds. Leave out for all four."),
        paused: z.boolean().optional().describe("true for paused lists only, false for active lists only. Leave out for both."),
      },
      ...READ,
      run: async (params: { type?: WatchlistType[]; paused?: boolean }) => {
        const query: Record<string, string> = {};
        if (params.type?.length) query.type = params.type.join(",");
        if (params.paused !== undefined) query.disabled = String(params.paused);
        const result = (await client.get("/api-watchlists", query)) as { data?: Summary[] };
        const data = (result?.data ?? []).map((w) => withAppUrl(w, w.type));
        return answer({ ...result, data });
      },
    },

    {
      name: "watchlist_get",
      sets: ["mentions"],
      title: "Read one watchlist",
      description:
        "Read one watchlist in full: objective, keywords with their required and excluded words, labels, Slack alert, refresh rate, and tracked people or companies, plus app_url. Call watchlist_list first when you do not know the id or the exact name. To see every list at once, use watchlist_list instead.",
      input: ref,
      ...READ,
      run: async (params: WatchlistRef) => {
        const found = await findWatchlist(client, params);
        const result = await client.get(ENDPOINT[found.type], { id: found.id });
        return answer(withAppUrl(result, found.type, found.slug));
      },
    },

    {
      name: "watchlist_create",
      sets: ["mentions"],
      title: "Create a watchlist",
      description:
        "Create one watchlist of any kind and get back its id and app_url. Call watchlist_list first: when a list already covers this audience, use watchlist_update instead. One watchlist covers one signal for one audience. keyword and reddit: pass keywords (exact terms) or prompt (a plain description OutX turns into keywords and labels), not both; with keywords, add an objective for sharper ranking. people: pass profiles. company: pass companies. The same inputs again within two minutes return the first watchlist, not a second one. " +
        `Company watchlists: ${EXTENSION_NOTE}`,
      input: {
        type: z.enum(WATCHLIST_TYPES).describe("The kind of watchlist: keyword (LinkedIn posts by keyword), reddit, people or company."),
        name: z.string().optional().describe("The watchlist's name. Made up when left out."),
        description: z.string().optional().describe("A short note on the watchlist."),
        keywords: keywordList(`keyword and reddit: the exact terms to track, such as ["ai hiring"]. Pass this or prompt. ${PLAN_LIMITS}`),
        required_keywords: keywordList("keyword and reddit, with keywords: a post must contain every one of these words."),
        excluded_keywords: keywordList("keyword and reddit, with keywords: a post containing any of these words is left out."),
        prompt: z
          .string()
          .optional()
          .describe("keyword and reddit: a plain description of what to track, such as 'People asking for a LinkedIn listening tool'. OutX writes the keywords and labels. Pass this or keywords."),
        objective: z
          .string()
          .optional()
          .describe("keyword and reddit, with keywords: one sentence on who or what to find and why. It drives relevance ranking."),
        labels: z
          .array(labelSchema)
          .optional()
          .describe("keyword and reddit, with keywords: intent labels, as names or {name, description, default} objects."),
        profiles: memberList("people: LinkedIn profile links, slugs or URNs to track. At most 200."),
        companies: memberList("company: LinkedIn company links, slugs or URNs to track. At most 200."),
        refresh_hours: refreshHours,
        idempotency_key: z
          .string()
          .max(128)
          .optional()
          .describe("Your own retry key. The same key within two minutes returns the first watchlist. Left out, the server makes one from the inputs."),
      },
      ...WRITE,
      run: async (params: Record<string, any> & { type: WatchlistType }) => {
        const type = params.type;
        onlyFor(type, params, { ...KIND_FIELDS, objective: ["keyword", "reddit"] });
        const body: Record<string, unknown> = {};

        if (type === "keyword" || type === "reddit") {
          const hasKeywords = Array.isArray(params.keywords) && params.keywords.length > 0;
          const hasPrompt = typeof params.prompt === "string" && params.prompt.trim().length > 0;
          if (hasKeywords === hasPrompt) {
            throw badInput(
              hasKeywords ? "Pass keywords or prompt, not both." : "A keyword or Reddit watchlist needs keywords or a prompt.",
              "Send keywords (exact terms) or prompt (a plain description OutX turns into keywords), then call again."
            );
          }
          if (hasPrompt) {
            // OutX writes the rest from the prompt; say so instead of dropping them.
            const ignored = ["description", "objective", "labels", "required_keywords", "excluded_keywords"].filter(
              (key) => params[key] !== undefined
            );
            if (ignored.length) {
              throw badInput(
                `prompt makes OutX write the watchlist itself, so ${ignored.join(", ")} cannot be sent with it.`,
                "Send prompt alone, or send keywords with those fields instead of prompt."
              );
            }
            body.prompt = params.prompt.trim();
          } else {
            body.keywords = keywordEntries(params.keywords, params.required_keywords, params.excluded_keywords);
            if (params.description) body.description = params.description;
            if (params.objective) body.objective = params.objective;
            if (params.labels) body.labels = toApiLabels(params.labels);
          }
        } else {
          const field = type === "people" ? "profiles" : "companies";
          if (!params[field]?.length) {
            throw badInput(`A ${type} watchlist needs ${field}.`, `Pass ${field} as LinkedIn URLs, slugs or URNs, then call again.`);
          }
          body[field] = params[field];
          if (params.description) body.description = params.description;
        }
        if (params.name) body.name = params.name;
        if (params.refresh_hours !== undefined) body.fetchFreqInHours = params.refresh_hours;
        // The API returns the list the first call made when the same key comes
        // again within two minutes. With no key from the agent, the same inputs
        // make the same key, so a retry after a lost answer makes no second list.
        // A prompt create gets no made-up key: the API matches a repeated
        // prompt itself, and a key would switch that match off.
        const key = params.idempotency_key?.trim();
        if (key) body.idempotency_key = key;
        else if (!body.prompt) body.idempotency_key = `mcp-${createHash("sha256").update(JSON.stringify({ type, body })).digest("hex")}`;

        const result = await client.post(ENDPOINT[type], body);
        return answer(withAppUrl(result, type), generatedSummary(result));
      },
    },

    {
      name: "watchlist_update",
      sets: ["mentions"],
      title: "Change a watchlist",
      description:
        "Change one watchlist: name, pause or resume, refresh rate, Slack alert, objective, labels, keywords, or tracked people and companies. Name it by watchlist_id or watchlist_name, from watchlist_list. keywords replace the whole keyword list unless append is true. labels replace the whole label set, so call watchlist_get first to keep the ones you want. Sending required_keywords or excluded_keywords without keywords rewrites every keyword of the list: collected posts lose the link to the keyword that matched them, and a keyword someone else adds at the same moment can be lost. prompt rebuilds the keywords and labels from a new description and goes alone. To grow a people or company list use add_profiles or add_companies here, not watchlist_create. Confirm with the person before replacing keywords or labels, sending required_keywords or excluded_keywords without keywords, sending prompt, or removing people or companies.",
      input: {
        ...ref,
        name: z.string().optional().describe("New name."),
        paused: z
          .boolean()
          .optional()
          .describe("true pauses collecting, false resumes it. A paused keyword or Reddit list takes no other change unless paused: false is sent with it."),
        refresh_hours: refreshHours,
        slack_webhook_url: z.string().nullable().optional().describe("Slack incoming webhook for alerts. null removes it."),
        objective: z.string().nullable().optional().describe("keyword only: new one-sentence objective. null or empty clears it."),
        keywords: z
          .array(z.string())
          .min(1)
          .optional()
          .describe(
            "keyword and reddit: the new keywords, at least one. They replace every current keyword unless append is true. To stop tracking, pause the watchlist instead."
          ),
        append: z
          .boolean()
          .optional()
          .describe(
            "keyword and reddit: true adds keywords and keeps the current ones. Added keywords get only the required_keywords and excluded_keywords sent in the same call, not the words the current keywords have."
          ),
        required_keywords: keywordList(
          "keyword and reddit: a post must contain every one of these words. Keywords that already exist keep their own any-or-all setting. Applies to the keywords sent, or to every current keyword when none are sent, which rewrites every keyword: collected posts lose the link to the keyword that matched them. Confirm with the person first."
        ),
        excluded_keywords: keywordList("keyword and reddit: a post containing any of these words is left out. Applies like required_keywords."),
        labels: z.array(labelSchema).optional().describe("keyword and reddit: the new label set. It replaces every current label."),
        prompt: z.string().optional().describe("keyword and reddit: rebuild keywords and labels from this description. Send it alone."),
        add_profiles: memberList("people: profile links, slugs or URNs to start tracking."),
        remove_profiles: memberList("people: profile links, slugs or URNs to stop tracking."),
        add_companies: memberList("company: company links, slugs or URNs to start tracking."),
        remove_companies: memberList("company: company links, slugs or URNs to stop tracking."),
      },
      ...WRITE,
      destructive: true,
      run: async (params: Record<string, any>) => {
        const found = await findWatchlist(client, params);
        const type = found.type;
        onlyFor(type, params, { ...KIND_FIELDS, objective: ["keyword"] });

        const hasPrompt = typeof params.prompt === "string" && params.prompt.trim().length > 0;
        // An empty name means no rename: the API refuses it, which would also block the rest of the change.
        const patching = [
          "name", "paused", "refresh_hours", "slack_webhook_url", "objective", "keywords", "required_keywords",
          "excluded_keywords", "labels", "add_profiles", "remove_profiles", "add_companies", "remove_companies",
        ].filter((key) => (key === "name" ? !!params.name?.trim() : params[key] !== undefined));
        if (hasPrompt && patching.length) {
          throw badInput(
            `prompt rebuilds the whole watchlist, so it cannot be sent with ${patching.join(", ")}.`,
            "Send prompt alone, or the fields to change without prompt."
          );
        }
        if (!hasPrompt && patching.length === 0) {
          throw badInput("Nothing to change.", "Pass at least one field to change, such as name, paused or keywords.");
        }
        if (params.append && !params.keywords?.length) {
          throw badInput("append adds keywords, but no keywords were sent.", "Pass keywords with append: true.");
        }

        const body: Record<string, unknown> = { id: found.id };
        if (hasPrompt) {
          body.prompt = params.prompt.trim();
        } else {
          if (params.name?.trim()) body.name = params.name;
          if (params.paused !== undefined) body.disable = params.paused;
          if (params.refresh_hours !== undefined) body.fetchFreqInHours = params.refresh_hours;
          for (const key of ["slack_webhook_url", "objective", "add_profiles", "remove_profiles", "add_companies", "remove_companies"]) {
            if (params[key] !== undefined) body[key] = params[key];
          }
          if (params.labels) body.labels = toApiLabels(params.labels);
          if (params.keywords?.length) {
            body.keywords = keywordEntries(params.keywords, params.required_keywords, params.excluded_keywords);
            if (params.append) body.append = true;
          } else if (params.required_keywords !== undefined || params.excluded_keywords !== undefined) {
            // The API changes required or excluded words only with the keywords
            // they belong to, so a change to them alone was silently dropped.
            // Send the list's own keywords back with the new words, keeping each
            // keyword's other words and how its required words combine.
            const current = (await client.get(ENDPOINT[type], { id: found.id })) as { keyword_tracking?: TrackedKeyword[] };
            const rows = Array.isArray(current?.keyword_tracking) ? current.keyword_tracking : [];
            if (rows.length === 0) {
              throw badInput("This watchlist has no keywords to apply those words to.", "Pass keywords too.");
            }
            body.keywords = rows.map((row) => ({
              keyword: row.primary_keyword,
              required_keywords: params.required_keywords ?? row.required_keywords ?? [],
              excluded_keywords: params.excluded_keywords ?? row.excluded_keywords ?? [],
              ...(typeof row.include_all_required === "boolean" ? { include_all_required: row.include_all_required } : {}),
            }));
          }
        }

        const result = await client.put(ENDPOINT[type], body);
        // The API replaces keywords by deleting them all, then adding each one; one
        // that fails to come back is listed with success false under an HTTP 200.
        const failed = ((result as { results?: Array<{ success?: boolean; keyword?: string; error?: string }> })?.results ?? []).filter(
          (r) => r.success === false
        );
        if (failed.length > 0) {
          throw new ToolError(
            "upstream_error",
            `The watchlist was updated, but ${failed.length} keyword${failed.length === 1 ? "" : "s"} could not be saved and ${failed.length === 1 ? "is" : "are"} not tracked now: ${failed
              .map((r) => `${r.keyword} (${r.error ?? "no reason given"})`)
              .join("; ")}.`,
            "Tell the person which keywords were lost. Call watchlist_get to see what is tracked now, then add the missing keywords with append: true."
          );
        }
        // A rename gives the list a new slug the answer does not carry, so no link rather than a stale one.
        return answer(withAppUrl(result, type, body.name !== undefined ? undefined : found.slug), memberChangeSummary(result));
      },
    },

    {
      name: "watchlist_delete",
      sets: ["mentions"],
      title: "Delete a watchlist",
      description:
        "Delete a watchlist and every post it collected. This cannot be undone. Name it by watchlist_id or watchlist_name, from watchlist_list, and confirm the name with the person first. To stop collecting and keep the posts, use watchlist_update with paused true instead. If no answer comes back, call watchlist_list to check; never repeat a delete by name.",
      input: ref,
      ...WRITE,
      destructive: true,
      run: async (params: WatchlistRef) => {
        const found = await findWatchlist(client, params);
        const result = await client.delete(ENDPOINT[found.type], { id: found.id });
        return answer(
          result,
          `Deleted the ${found.type} watchlist ${found.name ? `"${found.name}" ` : ""}(${found.id}). To check, call watchlist_list; never repeat a delete by name.`
        );
      },
    },
  ];
}
