import { readFileSync } from "node:fs";
import { TrackerIssue } from "@codeden/contracts";
import { describe, expect, it, vi } from "vitest";
import {
  type ItsaplanIssue,
  type ItsaplanProject,
  ItsaplanProjectCache,
  ItsaplanProjectMap,
  issueUrl,
  toTrackerIssue,
} from "../src/services/trackers/itsaplan/map";

const fixture = (name: string) =>
  JSON.parse(readFileSync(new URL(`./fixtures/itsaplan/${name}`, import.meta.url), "utf8"));

// The live project (columns, types, label `found-by-agent` id 13, assignees) and issue CDEN-24.
const projectRaw: ItsaplanProject = fixture("project.json").response.body;
const detail: ItsaplanIssue = fixture("issue-detail.json").response.body;
const listRow: ItsaplanIssue = fixture("issues-list.json").response.body[0];
const project = new ItsaplanProjectMap(projectRaw);
const QWENNY = "19055cdf-2eef-48b5-ba75-be215b08cf73";
const ctx = { projectId: "p1", project, webBaseUrl: "https://plan.example.com/" };

const map = (patch: Partial<ItsaplanIssue> = {}, extras = {}, overrides = {}) =>
  toTrackerIssue({ ...detail, ...patch }, { ...ctx, typeOverrides: overrides }, extras);

describe("itsaplan → TrackerIssue", () => {
  it("maps identity, body, url and timestamps from a real issue", () => {
    const issue = map({}, { creatorUserId: QWENNY, comments: 3 });
    expect(issue).toMatchObject({
      projectId: "p1",
      tracker: "itsaplan",
      number: 24,
      key: "CDEN-24",
      externalId: "400",
      title: detail.title,
      body: detail.description,
      url: "https://plan.example.com/team/issue/CDEN-24",
      author: "qwenny",
      comments: 3,
      createdAt: detail.createdAt,
      updatedAt: detail.updatedAt,
    });
    // It is a valid contract value, and `key` survives the transform.
    expect(TrackerIssue.parse(issue).key).toBe("CDEN-24");
  });

  it("maps a list row (no description, no creator) with null body and author", () => {
    const issue = toTrackerIssue(listRow, ctx);
    expect(issue).toMatchObject({
      number: 23,
      key: "CDEN-23",
      body: null,
      author: null,
      comments: 0,
    });
  });

  it.each([
    // column id, status name, state, stateReason, closedAt = statusSince?
    [46, "Backlog", "open", null, false],
    [51, "Triage", "open", null, false],
    [47, "Todo", "open", null, false],
    [48, "In Progress", "open", null, false],
    [52, "GitHub", "open", null, false],
    [49, "Done", "closed", "completed", true],
    [50, "Canceled", "closed", "not_planned", true],
  ] as const)("column %i (%s) → %s / %s", (columnId, statusName, state, stateReason, closed) => {
    const issue = map({ columnId, statusSince: "2026-12-02T09:00:00.000Z" });
    expect(issue).toMatchObject({ state, stateReason, statusName });
    expect(issue.closedAt).toBe(closed ? "2026-12-02T09:00:00.000Z" : null);
  });

  it("an unknown column is open with no status name", () => {
    expect(map({ columnId: 999 })).toMatchObject({
      state: "open",
      stateReason: null,
      statusName: null,
      closedAt: null,
    });
  });

  it.each([
    // typeId, overrides, type, typeName
    [34, {}, "feature", "Feature"],
    [35, {}, "bug", "Bug"],
    [36, {}, "task", "Task"],
    [37, {}, "chore", "Tech debt"],
    [38, {}, null, "Research"],
    [38, { Research: "docs" }, "docs", "Research"],
    [35, { Bug: "task" }, "task", "Bug"],
    [38, { research: "docs" }, "docs", "Research"],
    [null, {}, null, null],
    [999, {}, null, null],
  ] as const)("type %s with overrides %j → %s", (typeId, overrides, type, typeName) => {
    expect(map({ typeId }, {}, overrides)).toMatchObject({ type, typeName });
  });

  it.each([
    // labelIds, labels
    [[], []],
    [[13], ["found-by-agent"]],
    [[13, 404], ["found-by-agent"]],
  ])("labelIds %j → %j", (labelIds, labels) => {
    expect(map({ labelIds }).labels).toEqual(labels);
  });

  it.each([
    // creatorUserId, author
    [QWENNY, "qwenny"],
    ["not-a-member", null],
    [null, null],
    [undefined, null],
  ])("creator %s → author %s", (creatorUserId, author) => {
    expect(map({}, { creatorUserId }).author).toBe(author);
  });

  it("label names map back to ids, listing the missing ones", () => {
    expect(project.labelIds(["found-by-agent", "nope"])).toEqual({ ids: [13], missing: ["nope"] });
  });

  it.each([
    ["https://plan.example.com", "team", "CDEN-1", "https://plan.example.com/team/issue/CDEN-1"],
    ["https://plan.example.com//", "team", "CDEN-1", "https://plan.example.com/team/issue/CDEN-1"],
    ["http://localhost:3000/app", "7", "X-2", "http://localhost:3000/app/7/issue/X-2"],
  ])("url(%s, %s, %s) → %s", (base, team, identifier, url) => {
    expect(issueUrl(base, team, identifier)).toBe(url);
  });
});

describe("ItsaplanProjectCache", () => {
  it("reads the project once until invalidated, and retries after a failure", async () => {
    const get = vi.fn().mockRejectedValueOnce(new Error("down")).mockResolvedValue(projectRaw);
    const cache = new ItsaplanProjectCache({ get } as never, "CDEN");
    await expect(cache.get()).rejects.toThrow("down");
    const first = await cache.get();
    expect(await cache.get()).toBe(first);
    expect(get).toHaveBeenCalledTimes(2);
    expect(get).toHaveBeenLastCalledWith("/projects/CDEN");
    cache.invalidate();
    expect(await cache.get()).not.toBe(first);
    expect(get).toHaveBeenCalledTimes(3);
  });
});
