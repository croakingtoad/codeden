import { readFileSync } from "node:fs";
import { TrackerIssue } from "@codeden/contracts";
import { describe, expect, it } from "vitest";
import { MemorySecretStore } from "../src/services/secrets";
import { ItsaplanClient } from "../src/services/trackers/itsaplan/client";
import {
  type ItsaplanIssue,
  type ItsaplanProject,
  ItsaplanProjectCache,
} from "../src/services/trackers/itsaplan/map";
import {
  CHECKLIST_BATCH,
  CHECKLIST_TITLE,
  closingKeywordFor,
  ItsaplanChecklistOpenError,
  ItsaplanPartialCreateError,
  ItsaplanWriter,
  parseClosingRefs,
  parseIssueRefs,
} from "../src/services/trackers/itsaplan/write";

const fixture = (name: string) =>
  JSON.parse(readFileSync(new URL(`./fixtures/itsaplan/${name}`, import.meta.url), "utf8"));

// The live CDEN project: columns Backlog 46 (backlog), Triage 51 (backlog), Todo 47, In Progress 48
// and GitHub 52 (started), Done 49, Canceled 50; label `found-by-agent` 13; types Feature 34 … .
const projectRaw: ItsaplanProject = fixture("project.json").response.body;
// CDEN-24, id 400, in In Progress (48), no labels.
const detail: ItsaplanIssue = fixture("issue-detail.json").response.body;
const commentsPage = fixture("issue-feed-comments.json").response.body;
const labelCreated = fixture("label-create.json").response;
const GARY = "9a4915d2-83ad-4028-8439-afe1340d34ed";
const QWENNY = "19055cdf-2eef-48b5-ba75-be215b08cf73";
const REF = { number: 24, key: "CDEN-24" };

type Reply = { status: number; body?: unknown };
type Handler = Reply | ((body: unknown, url: URL) => Reply);

/** itsaplan at the HTTP boundary: answers by `METHOD /path`, and records every request. */
function setup(routes: Record<string, Handler>, missingLabels: "create" | "skip" = "create") {
  const secrets = new MemorySecretStore();
  void secrets.set("itsaplan.token", "test-key");
  const calls: Array<{ route: string; body: unknown; url: URL }> = [];
  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const route = `${init?.method ?? "GET"} ${url.pathname.replace(/^\/api/, "")}`;
    const body = init?.body ? JSON.parse(init.body as string) : undefined;
    calls.push({ route, body, url });
    const handler = routes[route];
    if (!handler)
      return new Response(JSON.stringify({ error: `no route ${route}` }), { status: 500 });
    const reply = typeof handler === "function" ? handler(body, url) : handler;
    return new Response(reply.body === undefined ? null : JSON.stringify(reply.body), {
      status: reply.status,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
  const client = new ItsaplanClient({
    secrets,
    baseUrl: "http://itsaplan.test/api",
    fetch: fetchFn,
  });
  const logs: string[] = [];
  const writer = new ItsaplanWriter({
    client,
    project: new ItsaplanProjectCache(client, "CDEN"),
    projectKey: "CDEN",
    projectId: "p1",
    webBaseUrl: "https://plan.example.com",
    missingLabels,
    identityUserId: QWENNY,
    log: (m) => logs.push(m),
  });
  const sent = (route: string) => calls.filter((c) => c.route === route).map((c) => c.body);
  return { writer, calls, sent, logs };
}

const ok = (body: unknown): Reply => ({ status: 200, body });
const issueN = (n: number, patch: Partial<ItsaplanIssue> = {}): Reply =>
  ok({ ...detail, id: 400 + n, sequenceNumber: n, identifier: `CDEN-${n}`, ...patch });
const PROJECT = { "GET /projects/CDEN": ok(projectRaw) };

describe("itsaplan createIssue", () => {
  it("files into the first backlog column with type, parent, cycle, labels, blocked_by and checklist", async () => {
    const created = { ...detail, id: 500, sequenceNumber: 60, identifier: "CDEN-60", columnId: 46 };
    const { writer, sent } = setup({
      ...PROJECT,
      "GET /projects/CDEN/issues/3": issueN(3),
      "GET /projects/CDEN/issues/7": issueN(7),
      "POST /projects/CDEN/issues": { status: 201, body: created },
      "POST /issues/500/links": { status: 201, body: {} },
      "POST /issues/500/checklists": { status: 201, body: { id: 9 } },
      "POST /checklists/9/items/batch": { status: 201, body: [] },
    });
    const issue = await writer.createIssue({
      title: "New",
      body: "Body",
      labels: ["found-by-agent"],
      type: "bug",
      parent: "CDEN-3",
      phase: "12",
      blockedBy: ["CDEN-7"],
      checklist: ["one", "two"],
    });
    expect(sent("POST /projects/CDEN/issues")).toEqual([
      {
        columnId: 46,
        title: "New",
        description: "Body",
        typeId: 35,
        parentId: 403,
        cycleId: 12,
        labelIds: [13],
      },
    ]);
    expect(sent("POST /issues/500/links")).toEqual([{ targetIssueId: 407, kind: "blocked_by" }]);
    expect(sent("POST /issues/500/checklists")).toEqual([{ title: CHECKLIST_TITLE }]);
    expect(sent("POST /checklists/9/items/batch")).toEqual([
      { items: [{ content: "one" }, { content: "two" }] },
    ]);
    expect(issue).toMatchObject({
      key: "CDEN-60",
      number: 60,
      externalId: "500",
      state: "open",
      author: "qwenny",
      url: "https://plan.example.com/team/issue/CDEN-60",
    });
  });

  it("sends only title and column when nothing optional is given", async () => {
    const { writer, sent } = setup({
      ...PROJECT,
      "POST /projects/CDEN/issues": { status: 201, body: detail },
    });
    await writer.createIssue({ title: "Bare", body: "", labels: [] });
    expect(sent("POST /projects/CDEN/issues")).toEqual([{ columnId: 46, title: "Bare" }]);
  });

  it("sends more than 100 checklist items in batches of at most 100", async () => {
    const { writer, sent } = setup({
      ...PROJECT,
      "POST /projects/CDEN/issues": { status: 201, body: { ...detail, id: 500 } },
      "POST /issues/500/checklists": { status: 201, body: { id: 9 } },
      "POST /checklists/9/items/batch": (body) =>
        (body as { items: unknown[] }).items.length > CHECKLIST_BATCH
          ? { status: 422, body: { error: "too many" } }
          : { status: 201, body: [] },
    });
    const checklist = Array.from({ length: 250 }, (_, i) => `item ${i}`);
    await writer.createIssue({ title: "Big", body: "", labels: [], checklist });
    const batches = sent("POST /checklists/9/items/batch") as Array<{
      items: Array<{ content: string }>;
    }>;
    expect(batches.map((b) => b.items.length)).toEqual([100, 100, 50]);
    expect(batches.flatMap((b) => b.items.map((i) => i.content))).toEqual(checklist);
  });

  it("reports a failed checklist after the create as a partial create naming the issue", async () => {
    const { writer, sent } = setup({
      ...PROJECT,
      "POST /projects/CDEN/issues": { status: 201, body: { ...detail, id: 500 } },
      "POST /issues/500/checklists": { status: 500, body: { error: "boom" } },
    });
    const error = await writer
      .createIssue({ title: "Half", body: "", labels: [], checklist: ["one"] })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ItsaplanPartialCreateError);
    expect(error).toMatchObject({
      code: "itsaplan_partial_create",
      failedStep: "checklist",
      key: "CDEN-24",
      externalId: "500",
    });
    expect(sent("POST /projects/CDEN/issues")).toHaveLength(1);
  });

  it("reports a failed link the same way, and reads blockers before creating anything", async () => {
    const linkFails = setup({
      ...PROJECT,
      "GET /projects/CDEN/issues/7": issueN(7),
      "POST /projects/CDEN/issues": { status: 201, body: { ...detail, id: 500 } },
      "POST /issues/500/links": { status: 500, body: { error: "boom" } },
    });
    await expect(
      linkFails.writer.createIssue({ title: "T", body: "", labels: [], blockedBy: ["CDEN-7"] }),
    ).rejects.toMatchObject({ failedStep: "links", key: "CDEN-24" });

    const unknownBlocker = setup({
      ...PROJECT,
      "GET /projects/CDEN/issues/8": { status: 404, body: { error: "Issue not found" } },
      "POST /projects/CDEN/issues": { status: 201, body: detail },
    });
    const error = await unknownBlocker.writer
      .createIssue({ title: "T", body: "", labels: [], blockedBy: ["CDEN-8"] })
      .catch((e: unknown) => e);
    expect(error).not.toBeInstanceOf(ItsaplanPartialCreateError);
    expect(unknownBlocker.sent("POST /projects/CDEN/issues")).toEqual([]);
  });

  it("logs once per CodeDen type the project has no issue type for, and drops the type", async () => {
    const noBugType = {
      ...projectRaw,
      issueTypes: projectRaw.issueTypes.filter((t) => t.name.toLowerCase() !== "bug"),
    };
    const { writer, sent, logs } = setup({
      "GET /projects/CDEN": ok(noBugType),
      "POST /projects/CDEN/issues": { status: 201, body: detail },
    });
    await writer.createIssue({ title: "A", body: "", labels: [], type: "bug" });
    await writer.createIssue({ title: "B", body: "", labels: [], type: "bug" });
    expect(sent("POST /projects/CDEN/issues")).toEqual([
      { columnId: 46, title: "A" },
      { columnId: 46, title: "B" },
    ]);
    expect(logs.filter((l) => l.includes('no issue type for "bug"'))).toHaveLength(1);
  });

  it("returns an issue that passes the TrackerIssue schema", async () => {
    const { writer } = setup({
      ...PROJECT,
      "POST /projects/CDEN/issues": { status: 201, body: detail },
    });
    const issue = await writer.createIssue({ title: "Bare", body: "", labels: [] });
    expect(TrackerIssue.parse(issue)).toEqual(issue);
  });

  it("reports an answer that doesn't map to a valid TrackerIssue as a partial create", async () => {
    const { writer } = setup({
      ...PROJECT,
      "POST /projects/CDEN/issues": {
        status: 201,
        body: { ...detail, id: 500, sequenceNumber: -1 },
      },
    });
    const error = await writer
      .createIssue({ title: "Bad", body: "", labels: [] })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ItsaplanPartialCreateError);
    expect(error).toMatchObject({
      failedStep: "map",
      key: "CDEN-24",
      externalId: "500",
      cause: { name: "ZodError" },
    });
  });
});

describe("itsaplan comment", () => {
  it("returns the comment id and its anchor URL", async () => {
    const { writer, sent } = setup({
      "GET /projects/CDEN/issues/24": ok(detail),
      ...PROJECT,
      "POST /issues/400/comments": { status: 201, body: { ...commentsPage.items[0], id: 777 } },
    });
    expect(await writer.comment(REF, "hello")).toEqual({
      id: "777",
      url: "https://plan.example.com/team/issue/CDEN-24#comment-777",
    });
    // CodeDen's marker goes on as the second check of self-recognition (CDEN-32).
    expect(sent("POST /issues/400/comments")).toEqual([{ body: "hello\n\n<!-- codeden -->" }]);
  });
});

describe("itsaplan setStatus", () => {
  const routes = (columnId: number, patch: Handler = ok(detail)) => ({
    ...PROJECT,
    "GET /projects/CDEN/issues/24": ok({ ...detail, columnId }),
    "PATCH /issues/400": patch,
  });

  it("picks the column by stateType, never by name", async () => {
    // Rename every column: the choice must not change.
    const renamed = {
      ...projectRaw,
      columns: projectRaw.columns.map((c) => ({ ...c, name: "x" })),
    };
    const { writer, sent } = setup({ ...routes(48), "GET /projects/CDEN": ok(renamed) });
    await writer.setStatus(REF, "completed");
    await writer.setStatus(REF, "canceled");
    expect(sent("PATCH /issues/400")).toEqual([{ columnId: 49 }, { columnId: 50 }]);
  });

  it("leaves an issue alone when its column already has the stateType", async () => {
    const { writer, sent } = setup(routes(52));
    await writer.setStatus(REF, "started");
    expect(sent("PATCH /issues/400")).toEqual([]);
  });

  it("moves to the first started column from the backlog", async () => {
    const { writer, sent } = setup(routes(51));
    expect(await writer.setStatus(REF, "started")).toBe(true);
    expect(sent("PATCH /issues/400")).toEqual([{ columnId: 48 }]);
  });

  it("moves a Triage (backlog) issue to unstarted, but never one out of another stateType", async () => {
    const triage = setup(routes(51));
    expect(await triage.writer.setStatus(REF, "unstarted", { onlyFrom: ["backlog"] })).toBe(true);
    expect(triage.sent("PATCH /issues/400")).toEqual([{ columnId: 47 }]);

    const started = setup(routes(48));
    expect(await started.writer.setStatus(REF, "unstarted", { onlyFrom: ["backlog"] })).toBe(false);
    expect(started.sent("PATCH /issues/400")).toEqual([]);
  });

  it("reports no move when the issue already has the status", async () => {
    const { writer } = setup(routes(49));
    expect(await writer.setStatus(REF, "completed")).toBe(false);
  });

  it("surfaces a 409 for open checklist items as ItsaplanChecklistOpenError", async () => {
    const { writer } = setup(
      routes(48, {
        status: 409,
        body: {
          error: 'Close the open checklist items first: CDEN-24 "AC": x',
          code: "checklist_open",
        },
      }),
    );
    const error = await writer.setStatus(REF, "completed").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ItsaplanChecklistOpenError);
    expect(error).toMatchObject({ status: 409, code: "itsaplan_checklist_open", key: "CDEN-24" });
  });

  it("keeps other 409s (a WIP limit) as plain conflicts", async () => {
    const { writer } = setup(
      routes(48, { status: 409, body: { error: "WIP limit", code: "wip_limit_exceeded" } }),
    );
    const error = await writer.setStatus(REF, "completed").catch((e: unknown) => e);
    expect(error).not.toBeInstanceOf(ItsaplanChecklistOpenError);
    expect(error).toMatchObject({ code: "itsaplan_conflict" });
  });
});

describe("itsaplan setLabels", () => {
  it("creates a missing label on first use and applies it", async () => {
    let created = false;
    const { writer, sent } = setup({
      "GET /projects/CDEN/issues/24": ok({ ...detail, labelIds: [13] }),
      "GET /projects/CDEN": () =>
        ok(
          created
            ? { ...projectRaw, labels: [...projectRaw.labels, labelCreated.body] }
            : projectRaw,
        ),
      "POST /projects/CDEN/labels": () => {
        created = true;
        return labelCreated;
      },
      "PATCH /issues/400": ok(detail),
    });
    const result = await writer.setLabels(
      REF,
      { add: ["codeden"], remove: ["found-by-agent"] },
      { missing: "create" },
    );
    expect(sent("POST /projects/CDEN/labels")).toEqual([{ name: "codeden" }]);
    expect(sent("PATCH /issues/400")).toEqual([{ labelIds: [99] }]);
    expect(result).toEqual({ added: ["codeden"], removed: ["found-by-agent"], skipped: [] });
  });

  it("treats a 409 on label create (created meanwhile) as created", async () => {
    let reads = 0;
    const { writer, sent } = setup({
      "GET /projects/CDEN/issues/24": ok(detail),
      "GET /projects/CDEN": () =>
        ok(
          reads++
            ? { ...projectRaw, labels: [...projectRaw.labels, labelCreated.body] }
            : projectRaw,
        ),
      "POST /projects/CDEN/labels": {
        status: 409,
        body: { error: "A record with this name already exists." },
      },
      "PATCH /issues/400": ok(detail),
    });
    await writer.setLabels(REF, { add: ["codeden"], remove: [] }, { missing: "create" });
    expect(sent("PATCH /issues/400")).toEqual([{ labelIds: [99] }]);
  });

  it("skips a missing label and logs it once", async () => {
    const { writer, sent, logs } = setup({
      ...PROJECT,
      "GET /projects/CDEN/issues/24": ok(detail),
      "PATCH /issues/400": ok(detail),
    });
    const change = { add: ["nope", "found-by-agent"], remove: [] };
    const first = await writer.setLabels(REF, change, { missing: "skip" });
    await writer.setLabels(REF, change, { missing: "skip" });
    expect(first).toEqual({ added: ["found-by-agent"], removed: [], skipped: ["nope"] });
    expect(sent("POST /projects/CDEN/labels")).toEqual([]);
    expect(sent("PATCH /issues/400")).toEqual([{ labelIds: [13] }, { labelIds: [13] }]);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain('"nope"');
  });
});

describe("itsaplan link", () => {
  it("creates blocks, relates and duplicates links and tolerates existing ones", async () => {
    const { writer, sent } = setup({
      "GET /projects/CDEN/issues/24": ok(detail),
      "GET /projects/CDEN/issues/5": issueN(5),
      "GET /projects/CDEN/issues/6": issueN(6),
      "GET /projects/CDEN/issues/8": issueN(8),
      "POST /issues/400/links": (body) =>
        (body as { kind: string }).kind === "relates"
          ? { status: 409, body: { error: "These issues are already linked" } }
          : { status: 201, body: {} },
    });
    await writer.link(REF, {
      blocks: [{ number: 5, key: "CDEN-5" }],
      relates: [{ number: 6, key: "CDEN-6" }],
      duplicates: { number: 8, key: "CDEN-8" },
    });
    expect(sent("POST /issues/400/links")).toEqual([
      { targetIssueId: 405, kind: "blocks" },
      { targetIssueId: 406, kind: "relates" },
      { targetIssueId: 408, kind: "duplicates" },
    ]);
  });
});

describe("itsaplan issueAuthor and commenters", () => {
  it("takes the creator from the issue's `created` history entry", async () => {
    const { writer, calls } = setup({
      ...PROJECT,
      "GET /projects/CDEN/issues/24": ok(detail),
      "GET /issues/400/feed": ok({
        items: [
          { id: 1, kind: "history", action: "created", actorUserId: QWENNY },
          { id: 2, kind: "history", action: "moved", actorUserId: GARY },
        ],
        nextCursor: null,
      }),
    });
    expect(await writer.issueAuthor(REF)).toEqual({ login: "qwenny", association: "member" });
    const feed = calls.find((c) => c.route === "GET /issues/400/feed")?.url;
    expect(Object.fromEntries(feed?.searchParams ?? [])).toMatchObject({
      filter: "history",
      order: "asc",
    });
  });

  it("returns null and none when the creator is unknown", async () => {
    const { writer } = setup({
      ...PROJECT,
      "GET /projects/CDEN/issues/24": ok(detail),
      "GET /issues/400/feed": ok({ items: [], nextCursor: null }),
    });
    expect(await writer.issueAuthor(REF)).toEqual({ login: null, association: "none" });
  });

  it("lists every comment's author across pages, replies included", async () => {
    const cursor = { ts: "2026-11-06T17:36:53.620Z", id: 419 };
    const { writer, calls } = setup({
      ...PROJECT,
      "GET /projects/CDEN/issues/24": ok(detail),
      "GET /issues/400/feed": (_body, url) =>
        url.searchParams.get("cursor")
          ? ok({
              items: [{ ...commentsPage.items[0], id: 500, actorUserId: QWENNY }],
              nextCursor: null,
            })
          : ok({ items: commentsPage.items, nextCursor: cursor }),
    });
    const people = await writer.commenters(REF);
    expect(people.map((p) => p.login)).toEqual(["gary", "gary", "gary", "qwenny"]);
    const pages = calls.filter((c) => c.route === "GET /issues/400/feed");
    expect(pages[1]?.url.searchParams.get("cursor")).toBe(JSON.stringify(cursor));
  });
});

describe("itsaplan closing keywords", () => {
  it("writes `Fixes KEY-N`", () => {
    expect(closingKeywordFor({ number: 12, key: "CDEN-12" })).toBe("Fixes CDEN-12");
  });

  const mixed = [
    "Fixes CDEN-12",
    "refs cden-13",
    "Part of CDEN-3",
    "Closes: CDEN-14",
    "resolved CDEN-12",
    "Refs CDEN-12",
    "prefix CDEN-99 is not a keyword",
    "Fixes #5",
    "Fixes OTHER-4",
  ].join("\n");

  it("closes only with Fixes, Closes and Resolves (any form, any case)", () => {
    expect(parseClosingRefs("Fixes CDEN-12")).toEqual(["CDEN-12"]);
    expect(parseClosingRefs("closed cden-12, RESOLVES: CDEN-13")).toEqual(["CDEN-12", "CDEN-13"]);
    expect(parseClosingRefs(mixed)).toEqual(["CDEN-12", "CDEN-14", "OTHER-4"]);
  });

  it("never closes what Refs or Part of name", () => {
    expect(parseClosingRefs("Part of CDEN-3")).toEqual([]);
    expect(parseClosingRefs("Refs CDEN-12")).toEqual([]);
    expect(parseClosingRefs("ref: CDEN-12\npart  of CDEN-3")).toEqual([]);
    expect(parseClosingRefs("See CDEN-2; refs CDEN-2")).toEqual([]);
  });

  it("leaves out other projects' keys when given the project key", () => {
    expect(parseClosingRefs(mixed, "CDEN")).toEqual(["CDEN-12", "CDEN-14"]);
    expect(parseClosingRefs("Fixes cden-1", "cden")).toEqual(["CDEN-1"]);
  });

  it("parseIssueRefs returns every reference with its kind", () => {
    expect(parseIssueRefs(mixed, "CDEN")).toEqual([
      { key: "CDEN-12", kind: "closes" },
      { key: "CDEN-13", kind: "refs" },
      { key: "CDEN-3", kind: "partOf" },
      { key: "CDEN-14", kind: "closes" },
      { key: "CDEN-12", kind: "refs" },
    ]);
  });
});
