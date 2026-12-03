import { type Project, TrackerIssue, TrackerPhase } from "@codeden/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { IssueTracker, TrackerRef } from "../../src/services/trackers/types";

/**
 * The tracker contract (FR-S12): what every `IssueTracker` adapter must do. Each adapter runs it
 * over its own fake backend through a `ContractHarness`; optional methods are checked only where
 * `capabilities` claim them, and checked absent where they don't.
 */

/** One adapter over a fake backend, plus the backend changes people would make. */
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

export function describeTrackerContract(name: string, setup: () => ContractHarness): void {
  describe(`tracker contract: ${name}`, () => {
    let h: ContractHarness;
    beforeEach(() => {
      h = setup();
    });
    afterEach(() => h.close());

    const refOf = (issue: { number: number; key: string }): TrackerRef => ({
      number: issue.number,
      key: issue.key,
    });

    describe("sync", () => {
      it("lists every issue on a baseline, as valid tracker issues", async () => {
        h.seed({ title: "One", labels: ["bug"] });
        h.seed({ title: "Two" });
        const first = await h.tracker.sync(h.project, null);
        expect(first.changed).toBe(true);
        expect(first.cursor).not.toBeNull();
        expect(first.issues.map((i) => i.title).sort()).toEqual(["One", "Two"]);
        for (const issue of first.issues) {
          expect(TrackerIssue.parse(issue)).toMatchObject({
            tracker: h.tracker.kind,
            projectId: h.project.id,
            state: "open",
          });
        }
      });

      it("reports unchanged once caught up, keeping the cursor", async () => {
        h.seed({ title: "One" });
        const first = await h.tracker.sync(h.project, null);
        const second = await h.tracker.sync(h.project, first.cursor);
        const idle = await h.tracker.sync(h.project, second.cursor);
        expect(idle).toEqual({ issues: [], cursor: second.cursor, changed: false });
      });

      it("lists what changed since the cursor", async () => {
        h.seed({ title: "Still" });
        const moved = h.seed({ title: "Moves" });
        const first = await h.tracker.sync(h.project, null);
        const caughtUp = await h.tracker.sync(h.project, first.cursor);
        h.touch(moved);
        const next = await h.tracker.sync(h.project, caughtUp.cursor);
        expect(next.changed).toBe(true);
        expect(next.issues.map((i) => i.key)).toContain(moved.key);
        expect(next.cursor).not.toBe(caughtUp.cursor);
      });
    });

    describe("reads", () => {
      it("reads an issue with its recent comments", async () => {
        const ref = h.seed({ title: "Read me", body: "Details", labels: ["bug"] });
        h.addComment(ref, "ann", "First");
        const issue = await h.tracker.getIssue(h.project, ref);
        expect(issue).toMatchObject({
          key: ref.key,
          number: ref.number,
          title: "Read me",
          body: "Details",
          labels: ["bug"],
          state: "open",
        });
        expect(issue.recentComments.map((c) => [c.author, c.body])).toEqual([["ann", "First"]]);
      });

      it("says who opened an issue and who commented on it", async () => {
        const ref = h.seed({ title: "Who", author: "opener" });
        h.addComment(ref, "ann", "One");
        h.addComment(ref, "bob", "Two");
        expect((await h.tracker.issueAuthor(h.project, ref)).login).toBe("opener");
        const commenters = await h.tracker.commenters(h.project, ref);
        expect(commenters.map((c) => c.login)).toEqual(["ann", "bob"]);
      });

      it("names the account it writes as: the author of the issues it creates", async () => {
        const viewer = await h.tracker.viewerLogin(h.project);
        expect(viewer).toEqual(expect.any(String));
        const created = await h.tracker.createIssue(h.project, {
          title: "Mine",
          body: "",
          labels: [],
        });
        const author = await h.tracker.issueAuthor(h.project, refOf(created));
        expect(author.login?.toLowerCase()).toBe(viewer?.toLowerCase());
      });
    });

    describe("writes", () => {
      it("creates an issue, with its checklist where the tracker has checklists", async () => {
        const created = await h.tracker.createIssue(h.project, {
          title: "New",
          body: "Do it",
          labels: ["bug"],
          checklist: ["works", "tested"],
        });
        expect(TrackerIssue.parse(created)).toMatchObject({ title: "New", state: "open" });
        const issue = await h.tracker.getIssue(h.project, refOf(created));
        expect(issue).toMatchObject({ title: "New", body: "Do it", labels: ["bug"] });
        if (h.tracker.capabilities.checklists) {
          expect(issue.checklistItems?.map((i) => [i.text, i.done])).toEqual([
            ["works", false],
            ["tested", false],
          ]);
          expect(issue.checklist).toEqual({ done: 0, total: 2 });
        }
      });

      it("skips labels the project lacks, or creates them", async () => {
        const ref = h.seed({ title: "Label me" });
        h.defineLabel("bug");
        const skip = await h.tracker.setLabels(
          h.project,
          ref,
          { add: ["bug", "brand-new"], remove: [] },
          { missing: "skip" },
        );
        expect(skip).toEqual({ added: ["bug"], removed: [], skipped: ["brand-new"] });
        expect((await h.tracker.getIssue(h.project, ref)).labels).toEqual(["bug"]);

        const create = await h.tracker.setLabels(
          h.project,
          ref,
          { add: ["brand-new"], remove: ["bug"] },
          { missing: "create" },
        );
        expect(create.removed).toEqual(["bug"]);
        const labels = (await h.tracker.getIssue(h.project, ref)).labels;
        if (h.tracker.capabilities.createLabels) {
          expect(create).toMatchObject({ added: ["brand-new"], skipped: [] });
          expect(labels).toEqual(["brand-new"]);
        } else {
          expect(create).toMatchObject({ added: [], skipped: ["brand-new"] });
          expect(labels).toEqual([]);
        }
      });

      it("moves an issue only once, and only from the stateTypes asked", async () => {
        const ref = h.seed({ title: "Once" });
        expect(await h.tracker.setStatus(h.project, ref, "completed")).toBe(true);
        expect(await h.tracker.setStatus(h.project, ref, "completed")).toBe(false);
        // A closed issue is in none of these: left closed.
        const from = ["backlog", "unstarted"] as const;
        expect(await h.tracker.setStatus(h.project, ref, "started", { onlyFrom: from })).toBe(
          false,
        );
        expect((await h.tracker.getIssue(h.project, ref)).state).toBe("closed");
        expect(await h.tracker.setStatus(h.project, ref, "started")).toBe(true);
        expect((await h.tracker.getIssue(h.project, ref)).state).toBe("open");
      });

      it("moves an issue through its statuses", async () => {
        const ref = h.seed({ title: "Status" });
        const reasons = h.tracker.capabilities.stateReasons;

        await h.tracker.setStatus(h.project, ref, "completed");
        let issue = await h.tracker.getIssue(h.project, ref);
        expect(issue.state).toBe("closed");
        if (reasons) expect(issue.stateReason).toBe("completed");

        await h.tracker.setStatus(h.project, ref, "started");
        issue = await h.tracker.getIssue(h.project, ref);
        expect(issue).toMatchObject({ state: "open", closedAt: null });

        await h.tracker.setStatus(h.project, ref, "canceled");
        issue = await h.tracker.getIssue(h.project, ref);
        expect(issue.state).toBe("closed");
        if (reasons) expect(issue.stateReason).toBe("not_planned");
      });

      it("comments, and reads the comments after a count", async () => {
        const ref = h.seed({ title: "Talk" });
        await h.tracker.comment(h.project, ref, "first");
        const posted = await h.tracker.comment(h.project, ref, "second");
        expect(posted.id).toMatch(/\S/);
        expect(posted.url).toMatch(/^https?:\/\//);

        const all = await h.tracker.newComments(h.project, ref, 0);
        expect(all.map((c) => c.body)).toEqual(["first", "second"]);
        const after = await h.tracker.newComments(h.project, ref, 1);
        expect(after.map((c) => c.body)).toEqual(["second"]);
        expect(await h.tracker.newComments(h.project, ref, 2)).toEqual([]);
      });
    });

    describe("linkage", () => {
      it("parses the closing keyword it writes, and nothing else", async () => {
        const ref = h.seed({ title: "Close me" });
        const other = h.seed({ title: "Mentioned" });
        const line = h.tracker.closingKeywordFor(ref);
        expect(h.tracker.parseClosingRefs(`Some change.\n\n${line}`)).toEqual([ref.key]);
        expect(h.tracker.parseClosingRefs(`${line}\n${line}`)).toEqual([ref.key]);
        expect(h.tracker.parseClosingRefs(`See ${other.key}; refs ${other.key}`)).toEqual([]);
      });

      it("builds the issue's URL locally, naming the issue", () => {
        const ref = h.seed({ title: "Open me" });
        const url = new URL(h.tracker.issueUrl(h.project, ref));
        expect(["http:", "https:"]).toContain(url.protocol);
        const named = url.href.includes(ref.key) || url.href.includes(String(ref.number));
        expect(named).toBe(true);
      });
    });

    describe("optional methods follow capabilities", () => {
      it("lists phases only where the tracker has phases", async () => {
        if (!h.tracker.capabilities.phases) {
          expect(h.tracker.listPhases).toBeUndefined();
          return;
        }
        const phases = await h.tracker.listPhases?.(h.project);
        expect(phases).toBeDefined();
        for (const phase of phases ?? []) TrackerPhase.parse(phase);
        const first = phases?.[0];
        if (!first) {
          expect(phases).toEqual([]);
          return;
        }
        const created = await h.tracker.createIssue(h.project, {
          title: "In a phase",
          body: "",
          labels: [],
          phase: first.id,
        });
        expect((await h.tracker.getIssue(h.project, refOf(created))).phase?.id).toBe(first.id);
      });

      it("ticks checklist items only where the tracker has checklists", async () => {
        if (!h.tracker.capabilities.checklists) {
          expect(h.tracker.setChecklistItem).toBeUndefined();
          return;
        }
        const created = await h.tracker.createIssue(h.project, {
          title: "Criteria",
          body: "",
          labels: [],
          checklist: ["one", "two"],
        });
        const ref = refOf(created);
        const [item] = (await h.tracker.getIssue(h.project, ref)).checklistItems ?? [];
        if (!item) throw new Error("no checklist items");
        await h.tracker.setChecklistItem?.(h.project, ref, item.id, true);
        const issue = await h.tracker.getIssue(h.project, ref);
        expect(issue.checklistItems?.map((i) => i.done)).toEqual([true, false]);
        expect(issue.checklist).toEqual({ done: 1, total: 2 });
      });

      it("links blocking issues only where the tracker has dependencies", async () => {
        const caps = h.tracker.capabilities;
        if (!caps.dependencies) {
          if (!caps.relations) expect(h.tracker.link).toBeUndefined();
          return;
        }
        const first = h.seed({ title: "First" });
        const then = h.seed({ title: "Then" });
        await h.tracker.link?.(h.project, first, { blocks: [then] });
        expect((await h.tracker.getIssue(h.project, then)).blockedBy).toEqual([first.key]);
        expect((await h.tracker.getIssue(h.project, first)).links).toContainEqual({
          kind: "blocks",
          key: then.key,
        });
      });

      it("nests issues only where the tracker has a hierarchy", async () => {
        const epic = h.seed({ title: "Epic" });
        if (h.tracker.capabilities.hierarchy === 0) {
          // A flat tracker ignores `parent` and leaves the lifecycle fields out or null.
          const flat = await h.tracker.createIssue(h.project, {
            title: "Child",
            body: "",
            labels: [],
            parent: epic.key,
          });
          expect(flat.parentKey ?? null).toBeNull();
          const parent = await h.tracker.getIssue(h.project, epic);
          expect(parent.children ?? []).toEqual([]);
          expect(parent.childCount ?? null).toBeNull();
          return;
        }
        const child = await h.tracker.createIssue(h.project, {
          title: "Child",
          body: "",
          labels: [],
          parent: epic.key,
        });
        expect(child.parentKey).toBe(epic.key);
        const parent = await h.tracker.getIssue(h.project, epic);
        expect(parent.children).toEqual([refOf(child)]);
        expect(parent).toMatchObject({ childCount: 1, openChildCount: 1 });
        await h.tracker.setStatus(h.project, refOf(child), "completed");
        expect((await h.tracker.getIssue(h.project, epic)).openChildCount).toBe(0);
      });
    });
  });
}
