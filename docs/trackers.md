# Writing a tracker adapter

CodeDen reads and writes issues through one seam, so a project's issues can live in GitHub Issues or in another tracker. This guide is for people adding a tracker. It covers the port an adapter implements, the capability flags, the registry, the sync loop, and the tests every adapter must pass.

The code lives in `apps/server/src/services/trackers/`:

| File | What it holds |
|---|---|
| `types.ts` | `IssueTracker`, `TrackerCapabilities` and the types they use |
| `registry.ts` | `TrackerRegistry`: one adapter per tracker kind |
| `sync.ts` | `TrackerSync`: the polling loop |
| `source.ts` | `trackerSourceKey`: where a project's issues come from |
| `github/tracker.ts` | `GithubIssuesTracker`, the GitHub Issues adapter |
| `testing/test-tracker.ts` | `TestTracker`, an in-memory adapter for tests |

The shared shapes are in `packages/contracts/src/trackers.ts` (`TrackerIssue`, `TrackerIssueDetails`, `TrackerComment`, `TrackerPhase`, `TrackerStatus`), and the project's tracker config is `ProjectTracker` in `packages/contracts/src/entities/project.ts`.

## IssueTracker

Every adapter implements `IssueTracker` (`types.ts`). Each method takes the `Project`, so one adapter instance serves every project on that tracker; read the project's own settings (base URL, project key) from `project.tracker`.

| Group | Method | What it does |
|---|---|---|
| | `kind` | The `TrackerKind` it serves (`"github"`, `"itsaplan"`) |
| | `capabilities` | What the tracker supports (next section) |
| sync | `sync(project, cursor)` | Issues changed since `cursor` (all of them when `cursor` is null), the new cursor, and `changed` |
| sync | `newComments(project, ref, sinceCount)` | Comments after the first `sinceCount`, oldest first |
| reads | `viewerLogin(project)` | The login CodeDen writes as in the tracker (the author of its issues and comments), or null when unknown. The factory always trusts it and never acts on its own comments |
| reads | `getIssue(project, ref)` | One issue with up to 20 `recentComments`, plus `children`, `links`, `checklistItems` and `documents` where the tracker has them |
| reads | `issueAuthor(project, ref)` | Who opened it: `{ login, association }` |
| reads | `commenters(project, ref)` | Who commented, in order |
| reads | `listPhases?(project)` | Cycles, milestones or sprints. Only when `capabilities.phases` |
| writes | `createIssue(project, issue)` | Creates an issue from a `CreateTrackerIssue` and returns it |
| writes | `comment(project, ref, body)` | Posts a comment, returns `{ id, url }` |
| writes | `setLabels(project, ref, change, { missing })` | Adds and removes labels. Labels the project lacks are created (`missing: "create"`, when `createLabels`) or skipped, and reported in `skipped` |
| writes | `setStatus(project, ref, status)` | Moves the issue to `started` (open), `completed` or `canceled` (closed) |
| writes | `setChecklistItem?(project, ref, itemId, done)` | Ticks an acceptance criterion. Only when `capabilities.checklists` |
| writes | `link?(project, ref, links)` | Adds `blocks`, `relates` or `duplicates` links. Only when `capabilities.dependencies` |
| linkage | `issueUrl(project, ref)` | Where a person opens the issue in the tracker; built locally, no network call |
| linkage | `closingKeywordFor(ref)` | The PR-body line that closes the issue (`Fixes #12`, `Fixes CDEN-12`) |
| linkage | `parseClosingRefs(text)` | The keys of the issues a PR body or commit message closes |

A `TrackerRef` is `{ number, key }`: the per-project integer and the key people write (`#12`, `CDEN-12`). The issues an adapter returns are `TrackerIssue`s, with `tracker` set to the adapter's `kind` and `key` filled in. Fields the tracker doesn't have (type, parent, phase, priority, checklist) are left out or null.

The cursor is a string only your adapter reads. `TrackerSync` stores it and hands it back on the next poll. Two rules:

- When nothing changed since `cursor`, return `{ issues: [], cursor, changed: false }` with the same cursor.
- A listing may overlap the cursor (for example when the tracker filters by "updated at or after"). `TrackerSync` skips issues whose `updatedAt` it has already seen.

## Capability flags

`TrackerCapabilities` says what the tracker supports. The UI, the factory and the rest of the server read these flags; they never check the tracker kind.

| Flag | Meaning |
|---|---|
| `labels` | Issues carry labels |
| `createLabels` | Labels the project lacks can be created (otherwise they are skipped) |
| `stateReasons` | A closed issue says why: `completed` or `not_planned` |
| `issueTypes` | Issues have a type (`feature`, `bug`, `task`, ...) |
| `hierarchy` | How deep parent/child issues nest; `0` for flat issues |
| `phases` | Issues belong to phases; `listPhases` works |
| `dependencies` | Issues can block one another; `link` works |
| `checklists` | Issues carry checklists; `setChecklistItem` works |
| `priority` | Issues carry a priority |
| `conditionalPolling` | `sync` can ask "anything changed?" cheaply (an ETag) instead of a full read |
| `nativePrLinking` | A PR's closing keyword links and closes the issue without CodeDen's help |
| `runnerClaim` | CodeDen can claim an issue for its runner (assignee or delegate) |

An optional method exists exactly when its capability is on: `listPhases` with `phases`, `setChecklistItem` with `checklists`, `link` with `dependencies`. Leave the method out when the flag is off; the contract suite checks both directions. `CreateTrackerIssue`'s lifecycle fields (`type`, `parent`, `phase`, `blockedBy`, `checklist`) are optional, and an adapter ignores the ones its capabilities say it lacks.

For reference, `GITHUB_CAPABILITIES` in `github/tracker.ts` turns on `labels`, `createLabels`, `stateReasons`, `conditionalPolling` and `nativePrLinking`, and nothing else.

## The registry

`TrackerRegistry` (`registry.ts`) holds one adapter per kind:

- `get(kind)` returns the adapter for a kind, or null.
- `forProject(project)` returns the adapter for the project's `tracker` config, or null when the project has no tracker or no adapter serves its kind. Callers then skip issue work for that project; nothing throws.

`GithubService` (`apps/server/src/services/github/github-service.ts`) builds the default registry, which holds `GithubIssuesTracker` only. `ServicesOptions.trackers` (`apps/server/src/services/container.ts`) replaces it, which is how tests run the server on other trackers. The sync loop and the PM issue tools (`TrackerIssuesPort`, `apps/server/src/services/orchestration/issues-port.ts`) go through the same registry, so they poll and act through the same adapter instances.

## TrackerSync

`TrackerSync` (`sync.ts`) polls each project's tracker and turns what changed into events:

- It polls every project that has an adapter in the registry and isn't archived. GitHub projects on GitHub Issues are skipped (`polledElsewhere`): `GithubSync` polls their issues together with their PRs.
- Each poll calls `tracker.sync(project, cursor)` from the stored cursor.
- **The first import is silent.** The first poll of a project (or the first after its tracker or issue source changed) calls `sync(project, null)` and appends a single `tracker.synced` event with every issue, so connecting a tracker doesn't flood the PM.
- Later polls diff each listed issue against the stored one and append the same `issue.*` events GitHub produces (`issue.opened`, `issue.labeled`, `issue.commented`, `issue.updated`, ...). For `issue.commented` it reads the new comments with `newComments` (up to the last 10).
- Projects are polled every 60 seconds by default. Errors back off exponentially up to 15 minutes and are recorded as the project's last sync error.
- When a project's issue source changes (`trackerSourceKey` in `source.ts`: the tracker kind plus its origin, such as the repository or the tracker URL and project key), its synced issues are dropped and the new source is imported silently. A poll that was reading the old source when it changed is discarded.

An adapter doesn't append events or store anything itself: it answers `sync` and the reads, and `TrackerSync` does the rest.

## The contract suite

`describeTrackerContract(name, setup)` in `apps/server/test/support/tracker-contract.ts` is what every adapter must pass. `setup` returns a `ContractHarness`: your adapter over a fake backend, plus the changes people would make in the tracker.

```ts
export interface ContractHarness {
  tracker: IssueTracker;
  project: Project;
  /** An issue someone opened in the tracker. */
  seed(issue: { title: string; body?: string; labels?: string[]; author?: string }): TrackerRef;
  /** Someone edits the issue. */
  touch(ref: TrackerRef): void;
  /** Someone comments on the issue. */
  addComment(ref: TrackerRef, author: string, body: string): void;
  /** The project has this label. */
  defineLabel(name: string): void;
  close(): void;
}
```

The suite checks:

- **sync:** a baseline lists every issue as a valid `TrackerIssue`; an idle poll returns `changed: false` and keeps the cursor; a touched issue shows up after the cursor.
- **reads:** `getIssue` returns the issue with its recent comments; `issueAuthor` and `commenters` name the right people; an issue `createIssue` makes is authored by `viewerLogin`.
- **writes:** `createIssue` (with its checklist where the tracker has checklists); `setLabels` skips or creates missing labels, following `createLabels`; `setStatus` closes and reopens, with state reasons where `stateReasons`; `comment` returns an id and an `http(s)` URL, and `newComments` counts from `sinceCount`.
- **linkage:** `issueUrl` returns an `http(s)` URL naming the ref, without a network call; `parseClosingRefs` finds the line `closingKeywordFor` writes, once, and ignores mentions without a closing keyword.
- **capabilities:** `listPhases`, `setChecklistItem` and `link` work where their flag is on and are absent where it's off; with `hierarchy > 0`, a child created with `parent` shows up in its parent's `children`, `childCount` and `openChildCount`.

Add your adapter to `apps/server/test/tracker-contract.test.ts`, next to `GithubIssuesTracker` (over the fake GitHub in `support/github-env.ts`) and `TestTracker`. Run it with:

```sh
pnpm exec vitest run apps/server/test/tracker-contract.test.ts
```

## TestTracker

`TestTracker` (`testing/test-tracker.ts`) is an in-memory adapter that passes the contract suite with every lifecycle capability on (`TEST_TRACKER_CAPABILITIES`: hierarchy, phases, dependencies and checklists; `nativePrLinking` and `runnerClaim` off). Use it to test code that reads `capabilities` without a real tracker.

- `new TestTracker({ kind, prefix, capabilities, login })`. The kind defaults to `itsaplan`, the key prefix to `TT` (`TT-1`), and the account CodeDen writes as to `codeden`. `capabilities` overrides individual flags; a flag turned off removes its optional method.
- `seed`, `touch`, `addComment`, `defineLabel` and `addPhase` change it from outside, the way people working in the tracker would. Each takes the project first.

To run the server on it, put it in a registry and pass that as `trackers` in the services options.

## Adding a tracker

1. **Contracts first.** Add the kind to `TrackerKind` (`packages/contracts/src/common.ts`) and its config to `ProjectTracker` (`packages/contracts/src/entities/project.ts`), with a round-trip test.
2. **Issue source.** Add a case for the kind to `trackerSourceKey` (`source.ts`) built from the settings that decide which issues are synced (the tracker's URL and project, not the identity CodeDen writes as).
3. **The adapter.** Implement `IssueTracker` in `apps/server/src/services/trackers/<kind>/`, with a client for the tracker's API.
4. **Register it** in the default registry in `GithubService`.
5. **Pass the contract suite** over a fake backend in `tracker-contract.test.ts`.

## A minimal adapter

A flat tracker with labels and state reasons, and no phases, checklists, hierarchy or dependencies. `AcmeClient` stands in for your tracker's HTTP client, and the `acme` kind and its `baseUrl` and `projectKey` settings stand in for the contracts from step 1. This adapter passes the contract suite.

```ts
import type { Project, TrackerComment, TrackerIssue, TrackerStatus } from "@codeden/contracts";
import type {
  CreateTrackerIssue,
  IssueTracker,
  LabelChange,
  LabelResult,
  TrackerCapabilities,
  TrackerCursor,
  TrackerIssueFull,
  TrackerRef,
  TrackerSyncResult,
} from "../types";

/** What the tracker's API returns (your HTTP client maps its JSON to these). */
export interface AcmeIssue {
  id: number;
  title: string;
  body: string;
  labels: string[];
  author: string;
  open: boolean;
  reason: "done" | "dropped" | null;
  createdAt: string;
  updatedAt: string;
  closedAt: string | null;
  url: string;
  comments: TrackerComment[];
}

export interface AcmeClient {
  /** The account the client signs in as. */
  whoAmI(projectKey: string): Promise<{ login: string }>;
  /** Issues updated after `since` (all of them when null), oldest first. */
  listIssues(projectKey: string, since: string | null): Promise<AcmeIssue[]>;
  getIssue(projectKey: string, id: number): Promise<AcmeIssue>;
  createIssue(
    projectKey: string,
    issue: { title: string; body: string; labels: string[] },
  ): Promise<AcmeIssue>;
  addComment(projectKey: string, id: number, body: string): Promise<TrackerComment>;
  /** The labels the project has. */
  listLabels(projectKey: string): Promise<string[]>;
  updateIssue(
    projectKey: string,
    id: number,
    patch: { labels?: string[]; open?: boolean; reason?: "done" | "dropped" | null },
  ): Promise<void>;
}

const ACME_CAPABILITIES: TrackerCapabilities = {
  labels: true,
  createLabels: true,
  stateReasons: true,
  issueTypes: false,
  hierarchy: 0,
  phases: false,
  dependencies: false,
  checklists: false,
  priority: false,
  conditionalPolling: false,
  nativePrLinking: false,
  runnerClaim: false,
};

export class AcmeTracker implements IssueTracker {
  readonly kind = "acme" as const;
  readonly capabilities = ACME_CAPABILITIES;

  constructor(private readonly client: AcmeClient) {}

  async sync(project: Project, cursor: TrackerCursor): Promise<TrackerSyncResult> {
    const listed = await this.client.listIssues(projectKey(project), cursor);
    if (cursor !== null && listed.length === 0) return { issues: [], cursor, changed: false };
    const issues = listed.map((i) => toIssue(project, i));
    const newest = issues.reduce((max, i) => (i.updatedAt > max ? i.updatedAt : max), "");
    return { issues, cursor: newest || cursor, changed: true };
  }

  async newComments(project: Project, ref: TrackerRef, sinceCount: number) {
    const issue = await this.client.getIssue(projectKey(project), ref.number);
    return issue.comments.slice(sinceCount);
  }

  async viewerLogin(project: Project) {
    return (await this.client.whoAmI(projectKey(project))).login;
  }

  async getIssue(project: Project, ref: TrackerRef): Promise<TrackerIssueFull> {
    const issue = await this.client.getIssue(projectKey(project), ref.number);
    return { ...toIssue(project, issue), recentComments: issue.comments.slice(-20) };
  }

  async issueAuthor(project: Project, ref: TrackerRef) {
    const issue = await this.client.getIssue(projectKey(project), ref.number);
    return { login: issue.author, association: "none" as const };
  }

  async commenters(project: Project, ref: TrackerRef) {
    const issue = await this.client.getIssue(projectKey(project), ref.number);
    return issue.comments.map((c) => ({ login: c.author, association: "none" as const }));
  }

  async createIssue(project: Project, req: CreateTrackerIssue): Promise<TrackerIssue> {
    // No checklists, phases, hierarchy or dependencies: those fields of `req` are ignored.
    const { title, body, labels } = req;
    const created = await this.client.createIssue(projectKey(project), { title, body, labels });
    return toIssue(project, created);
  }

  async comment(project: Project, ref: TrackerRef, body: string) {
    const c = await this.client.addComment(projectKey(project), ref.number, body);
    return { id: String(c.id), url: c.url };
  }

  async setLabels(
    project: Project,
    ref: TrackerRef,
    change: LabelChange,
    opts: { missing: "create" | "skip" },
  ): Promise<LabelResult> {
    const key = projectKey(project);
    const known = new Set(await this.client.listLabels(key));
    // Creating a label here means setting it: the tracker adds labels it doesn't know.
    const added = change.add.filter((l) => opts.missing === "create" || known.has(l));
    const skipped = change.add.filter((l) => !added.includes(l));
    const issue = await this.client.getIssue(key, ref.number);
    const labels = new Set([...issue.labels, ...added]);
    for (const l of change.remove) labels.delete(l);
    await this.client.updateIssue(key, ref.number, { labels: [...labels] });
    return { added, removed: change.remove, skipped };
  }

  async setStatus(project: Project, ref: TrackerRef, status: TrackerStatus): Promise<void> {
    const open = status === "started";
    const reason = open ? null : status === "completed" ? "done" : "dropped";
    await this.client.updateIssue(projectKey(project), ref.number, { open, reason });
  }

  issueUrl(project: Project, ref: TrackerRef): string {
    // Built from the project's settings: no request to the tracker.
    return `${acmeSettings(project).baseUrl}/issues/${ref.key}`;
  }

  closingKeywordFor(ref: TrackerRef): string {
    return `Fixes ${ref.key}`;
  }

  parseClosingRefs(text: string): string[] {
    const re = /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?):?\s+([A-Z][A-Z0-9]*-\d+)\b/gi;
    return [...new Set([...text.matchAll(re)].map((m) => (m[1] ?? "").toUpperCase()))];
  }
}

function acmeSettings(project: Project) {
  if (project.tracker?.kind !== "acme") throw new Error(`${project.name} is not on Acme`);
  return project.tracker;
}

function projectKey(project: Project): string {
  return acmeSettings(project).projectKey;
}

function toIssue(project: Project, i: AcmeIssue): TrackerIssue {
  return {
    projectId: project.id,
    tracker: "acme",
    number: i.id,
    key: `${projectKey(project)}-${i.id}`,
    externalId: String(i.id),
    title: i.title,
    state: i.open ? "open" : "closed",
    url: i.url,
    labels: i.labels,
    author: i.author,
    body: i.body,
    comments: i.comments.length,
    createdAt: i.createdAt,
    updatedAt: i.updatedAt,
    closedAt: i.closedAt,
    stateReason: i.reason === "done" ? "completed" : i.reason === "dropped" ? "not_planned" : null,
    sessionIds: [],
  };
}
```

Things to notice:

- The optional methods (`listPhases`, `setChecklistItem`, `link`) are left out because their flags are off.
- `issueAuthor` and `commenters` return `association: "none"`: this tracker has no repository roles. `owner`, `member` and `collaborator` mean write access.
- The cursor is the newest `updatedAt` seen. An idle poll returns the cursor it was given with `changed: false`.

Its contract test gives the harness a fake `AcmeClient` that keeps issues in memory, and bumps `updatedAt` on every change:

```ts
describeTrackerContract("AcmeTracker (fake Acme)", () => {
  const acme = new FakeAcme(); // an in-memory AcmeClient, plus add() and comment()
  const ref = (i: AcmeIssue) => ({ number: i.id, key: `ACME-${i.id}` });
  return {
    tracker: new AcmeTracker(acme),
    project, // a project whose tracker is { kind: "acme", baseUrl: "https://acme.example", projectKey: "ACME" }
    seed: (issue) => ref(acme.add(issue)),
    touch: (r) => {
      const issue = acme.get(r.number);
      issue.title += " (edited)";
      issue.updatedAt = acme.tick();
    },
    addComment: (r, author, body) => void acme.comment(r.number, author, body),
    defineLabel: (name) => void acme.labels.add(name),
    close: () => {},
  };
});
```
