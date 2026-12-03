// Shared by the unit tests: the tool list over a stub client that records
// every API call and answers from a function the test gives.
import { allTools } from "../src/tools/index.js";
import type { ToolDef } from "../src/tools/define.js";

export type Call = { method: string; path: string; data?: unknown };

export function stubTools(answer: (call: Call) => unknown = () => ({})) {
  const calls: Call[] = [];
  const polls: Array<{ taskId: string; startedAt?: number }> = [];
  const record = (method: string) => async (path: string, data?: unknown) => {
    const call = { method, path, data };
    calls.push(call);
    const result = answer(call);
    if (result instanceof Error) throw result;
    return result;
  };
  const client = {
    get: record("GET"),
    post: record("POST"),
    put: record("PUT"),
    delete: record("DELETE"),
    pollTask: async (taskId: string, startedAt?: number) => {
      polls.push({ taskId, startedAt });
      return { polled: taskId };
    },
  };
  const tools: Record<string, ToolDef> = {};
  for (const tool of allTools(client as never)) tools[tool.name] = tool;
  return { tools, calls, polls };
}

/** The list endpoint's answer for a team with these watchlists. */
export const TEAM_LISTS = {
  data: [
    { id: "w-ai", type: "keyword", name: "AI hiring", slug: "ai-hiring" },
    { id: "w-red", type: "reddit", name: "Reddit asks", slug: "reddit-asks" },
    { id: "w-ppl", type: "people", name: "Founders", slug: "founders" },
    { id: "w-dup1", type: "keyword", name: "Twins", slug: "twins" },
    { id: "w-dup2", type: "company", name: "twins", slug: "twins-2" },
  ],
  count: 5,
};
