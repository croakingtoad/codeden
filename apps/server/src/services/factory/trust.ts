import {
  type FactoryItem,
  type FactoryLimits,
  type GithubAuthorAssociation,
  type TrackerKind,
  trackerLogin,
} from "@codeden/contracts";

/**
 * Who the factory works for (§10.1). On a public repository anyone can open an issue, so the
 * factory only takes on issues from trusted authors by itself: the logins in `trustedAuthors`
 * qualified with the project's tracker, and the account CodeDen uses on that tracker. Everything else is listed as ignored until a person
 * lets it in, and work let in that way is never merged automatically. Labels are no signal
 * of trust: issue templates can apply them for anyone.
 */

/**
 * Trusted logins on `tracker`, lower-cased (GitHub logins are case-insensitive): the trusted
 * authors qualified with it (a bare entry is a GitHub login, FR-ID4) and `viewer`, the account
 * CodeDen uses there. The same name on another tracker is someone else, so it is not trusted.
 * No tracker trusts only `viewer`.
 */
export function trustedLogins(
  limits: Pick<FactoryLimits, "trustedAuthors">,
  viewer: string | null,
  tracker: TrackerKind | null,
): Set<string> {
  const logins = new Set<string>();
  for (const entry of limits.trustedAuthors) {
    const author = trackerLogin(entry);
    if (author.tracker === tracker) logins.add(author.login.toLowerCase());
  }
  if (viewer) logins.add(viewer.toLowerCase());
  return logins;
}

/** Whether an issue's author is trusted. An unknown author never is. */
export function isTrustedAuthor(author: string | null, trusted: ReadonlySet<string>): boolean {
  if (!author) return false;
  return trusted.has(author.replace(/^@/, "").toLowerCase());
}

/** The repository's owner, members of the organization that owns it, and collaborators. */
const WRITE_ACCESS: ReadonlySet<GithubAuthorAssociation> = new Set([
  "owner",
  "member",
  "collaborator",
]);

/**
 * Whether an author's association with the repository (of an issue, a review or a comment)
 * gives them write access. Unknown (absent or null) never does.
 */
export function hasWriteAccess(association: GithubAuthorAssociation | null | undefined): boolean {
  return association != null && WRITE_ACCESS.has(association);
}

/**
 * Whether the factory may merge an item by itself: auto-merge is on and the work is trusted.
 * Work from an untrusted author that a person (or the PM) let in always waits for a human.
 */
export function mayAutoMerge(
  item: Pick<FactoryItem, "trust">,
  limits: Pick<FactoryLimits, "autoMerge">,
): boolean {
  return limits.autoMerge && item.trust === "trusted";
}
