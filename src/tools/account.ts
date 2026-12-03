import type { OutxClient } from "../client.js";
import type { ToolDef } from "./define.js";

export function accountTools(client: OutxClient): ToolDef[] {
  return [
    {
      name: "account_get",
      sets: "always",
      title: "Read the team's plan and usage",
      description:
        "Read the OutX team's plan, its limits and what it has used: watchlists, team members, tracked people and companies. Call it first in a session, and before watchlist_create to check what is left.",
      input: {},
      readOnly: true,
      destructive: false,
      idempotent: true,
      openWorld: false,
      run: () => client.get("/api-team"),
    },
  ];
}
