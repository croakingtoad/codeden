import { type ItsaplanAccount, ItsaplanBaseUrl, type ItsaplanTeam } from "@codeden/contracts";
import { ApiRequestError } from "@/lib/api/http";

/**
 * Settings → Integrations → itsaplan: the form's rules, kept out of the component so they can be
 * tested on their own.
 */

/** The base URL problem to show while typing, or null (an empty field shows none). */
export function baseUrlProblem(text: string): string | null {
  const value = text.trim();
  if (!value) return null;
  const parsed = ItsaplanBaseUrl.safeParse(value);
  return parsed.success
    ? null
    : "Enter an http:// or https:// URL, e.g. https://plan.example.com/api";
}

/** Which input an error belongs next to; `form` shows it under the action that failed. */
export type ItsaplanErrorField = "baseUrl" | "key" | "agentKey" | "form";

export interface ItsaplanErrorView {
  code: string;
  /** Short, distinct per kind of failure. */
  title: string;
  /** What happened and what to do; the server's own message when it is the more precise one. */
  detail: string;
  field: ItsaplanErrorField;
}

interface Known {
  title: string;
  field: ItsaplanErrorField;
  /** Used instead of the server's message (which may be terse or generic). */
  detail?: string;
  /** Added after the server's message. */
  hint?: string;
}

const KNOWN: Record<string, Known> = {
  itsaplan_invalid_url: { title: "Invalid base URL", field: "baseUrl" },
  itsaplan_key_required: {
    title: "API key needed",
    field: "key",
    detail:
      "Enter the API key to use with this URL. The saved key is only ever sent to the saved URL.",
  },
  itsaplan_unauthorized: {
    title: "Key rejected",
    field: "key",
    detail:
      "itsaplan rejected this key: it is wrong or was revoked. Copy the key from itsaplan again.",
  },
  itsaplan_forbidden: { title: "This key may not list agents", field: "form" },
  itsaplan_wrong_agent: { title: "Not the picked agent's key", field: "agentKey" },
  itsaplan_unreachable: {
    title: "Can't reach itsaplan",
    field: "form",
    hint: "Check the base URL, and that itsaplan is up and reachable from this computer.",
  },
  itsaplan_not_found: { title: "No itsaplan API at this URL", field: "baseUrl" },
  itsaplan_rate_limited: {
    title: "Rate limited by itsaplan",
    field: "form",
    hint: "Wait a minute, then try again.",
  },
  itsaplan_not_connected: {
    title: "Not connected",
    field: "form",
    detail: "No itsaplan key is saved. Enter a base URL and key, then test the connection.",
  },
  itsaplan_error: { title: "Unexpected answer from itsaplan", field: "form" },
  network: { title: "Can't reach CodeDen", field: "form" },
};

/**
 * An error from the itsaplan integration API as the screen shows it. `keyField` says which key
 * input the request used, so a rejected agent key shows under the agent key, not the first one.
 */
export function describeItsaplanError(
  error: unknown,
  keyField: "key" | "agentKey" = "key",
): ItsaplanErrorView {
  const message = error instanceof Error ? error.message : String(error);
  const code = error instanceof ApiRequestError ? error.code : "unknown";
  const known = KNOWN[code];
  if (!known) return { code, title: "Something went wrong", detail: message, field: "form" };
  const field = known.field === "key" ? keyField : known.field;
  const detail =
    known.detail ?? (known.hint ? `${message.replace(/\.?$/, ".")} ${known.hint}` : message);
  return { code, title: known.title, detail, field };
}

/** Whether the role usually lets a key list a team's AI agents. */
export function canListAgents(team: ItsaplanTeam): boolean {
  return team.role === "owner" || team.role === "manager";
}

/** The team to preselect for the agent picker: the first one this key manages, else the first. */
export function defaultTeamId(account: ItsaplanAccount): number | null {
  return (account.teams.find(canListAgents) ?? account.teams[0])?.id ?? null;
}

/** `Name (@username)`, or just the name when itsaplan has no handle. */
export function accountLabel(a: { name: string; username: string | null }): string {
  return a.username ? `${a.name} (@${a.username})` : a.name;
}

/** Where the saved key lives, in words. */
export function keychainLabel(keychain: "keyring" | "memory"): string {
  return keychain === "keyring"
    ? "stored in the OS keychain"
    : "held in memory only (no OS keychain): it is lost when the server stops";
}
