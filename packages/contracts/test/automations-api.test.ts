import { describe, expect, it } from "vitest";
import {
  Automation,
  AutomationFileFrontmatter,
  AutomationGuardsPatch,
  AutomationListResponse,
  CreateAutomationRequest,
  hasIssueTracker,
  isTrackerLogin,
  ListTemplatesQuery,
  RunAutomationResponse,
  TriageDecisionResponse,
  TriagePolicy,
  TriageReport,
  templateNeeds,
  trackerLogin,
  trackerOnCodeHost,
  UpdateAutomationRequest,
} from "../src";
import { sampleAutomation, ts } from "./fixtures";

const run = {
  id: "run-1",
  automationId: "a1",
  projectId: "p1",
  status: "running",
  triggeredBy: "manual",
  startedBy: { kind: "automation", id: "a1" },
  purpose: "Security audit",
  workKey: "automation:security-audit",
  scope: { projectId: "p1" },
  progress: null,
  skipReason: null,
  sessionId: "s1",
  startedAt: ts,
  finishedAt: null,
  error: null,
} as const;

describe("automations API (§10)", () => {
  it("round-trips an automation with a work key and a triage policy", () => {
    const triage = Automation.parse({
      ...sampleAutomation,
      workKey: "triage:{{issue.number}}",
      trigger: { type: "event", event: "issue.opened" },
      action: { type: "triage", policy: { autoStart: true }, instructions: "Be strict" },
    });
    expect(Automation.parse(JSON.parse(JSON.stringify(triage)))).toEqual(triage);
    expect(triage.action).toMatchObject({
      policy: { autoStart: true, comment: true, labels: { duplicate: ["duplicate"] } },
    });
    expect(TriagePolicy.parse({}).autoStart).toBe(false);
  });

  it("keeps guard patches sparse", () => {
    expect(AutomationGuardsPatch.parse({ maxPerDay: 2 })).toEqual({ maxPerDay: 2 });
    const fm = AutomationFileFrontmatter.parse({
      name: "Audit",
      trigger: { type: "cron", expression: "0 3 * * 1" },
      guards: { overlapPolicy: "queue" },
    });
    expect(fm).toMatchObject({
      action: "start_session",
      starter: false,
      guards: { overlapPolicy: "queue" },
    });
    expect(fm.guards).not.toHaveProperty("maxConcurrent");
  });

  it("splits requiresGithub into requiresCodeHost and requiresTracker (FR-A1)", () => {
    const base = { name: "Triage", trigger: { type: "manual" } };
    expect(AutomationFileFrontmatter.parse(base)).toMatchObject({
      requiresCodeHost: false,
      requiresTracker: false,
    });
    expect(AutomationFileFrontmatter.parse({ ...base, requiresTracker: true })).toMatchObject({
      requiresCodeHost: false,
      requiresTracker: true,
    });
    // Files written before the split still parse; the server reads `true` as both.
    expect(AutomationFileFrontmatter.parse({ ...base, requiresGithub: true }).requiresGithub).toBe(
      true,
    );
  });

  it("says what a project lacks to run a template", () => {
    const github = { kind: "github", tracker: { kind: "github" } } as const;
    const local = { kind: "local", tracker: null } as const;
    const both = { requiresCodeHost: true, requiresTracker: true };
    const tracker = { requiresCodeHost: false, requiresTracker: true };
    expect(templateNeeds(both, github)).toBeNull();
    expect(templateNeeds(both, local)).toBe("code_host");
    expect(templateNeeds(tracker, local)).toBe("tracker");
    expect(templateNeeds(tracker, { kind: "github", tracker: null })).toBe("tracker");
    expect(hasIssueTracker(github)).toBe(true);
    expect(hasIssueTracker(local)).toBe(false);
    expect(trackerOnCodeHost(github.tracker)).toBe(true);
    expect(trackerOnCodeHost(null)).toBe(false);
  });

  it("takes tracker-qualified or bare logins in the authors filter (FR-ID4)", () => {
    const create = (authors: string[]) =>
      CreateAutomationRequest.safeParse({
        name: "x",
        trigger: { type: "event", event: "issue.opened", filter: { authors } },
        action: { type: "message_pm", message: "hi" },
      });
    const update = (authors: string[]) =>
      UpdateAutomationRequest.safeParse({
        trigger: { type: "event", event: "issue.opened", filter: { authors } },
      });
    for (const ok of [["octocat"], ["github:octocat", "itsaplan:qwenny"], ["renovate[bot]"]]) {
      expect(create(ok).success).toBe(true);
      expect(update(ok).success).toBe(true);
      // Stored as written: a bare entry stays bare (it means the project's tracker).
      const parsed = create(ok);
      expect(parsed.success && parsed.data.trigger).toMatchObject({ filter: { authors: ok } });
    }
    for (const bad of [["two words"], ["github:"], ["github:bad login"], ["itsaplan:a b"]]) {
      expect(create(bad).success).toBe(false);
      expect(update(bad).success).toBe(false);
    }
  });

  it("reads tracker-qualified logins: a bare one is on the tracker given (FR-ID4)", () => {
    expect(trackerLogin("octocat")).toEqual({ tracker: "github", login: "octocat" });
    expect(trackerLogin("octocat", "itsaplan")).toEqual({ tracker: "itsaplan", login: "octocat" });
    expect(trackerLogin(" itsaplan:@qwenny ")).toEqual({ tracker: "itsaplan", login: "qwenny" });
    expect(trackerLogin("github:x", "itsaplan")).toEqual({ tracker: "github", login: "x" });
    expect(isTrackerLogin("itsaplan:qwenny")).toBe(true);
    expect(isTrackerLogin("github:not valid")).toBe(false);
  });

  it("requires a template or a full definition to create", () => {
    expect(CreateAutomationRequest.safeParse({ templateId: "security-audit" }).success).toBe(true);
    expect(CreateAutomationRequest.safeParse({ name: "x" }).success).toBe(false);
    const full = CreateAutomationRequest.parse({
      name: "x",
      trigger: { type: "manual" },
      action: { type: "message_pm", message: "hi" },
    });
    expect(full.enabled).toBe(false);
  });

  it("round-trips run results, list responses and triage shapes", () => {
    for (const value of [
      { status: "started", run, sessionId: "s1" },
      { status: "queued", run: { ...run, status: "queued" }, sessionId: "s1", behind: ["s0"] },
      {
        status: "skipped",
        run: { ...run, status: "skipped", skipReason: "overlap", sessionId: null },
      },
      { status: "joined", sessionId: "s1" },
    ]) {
      expect(RunAutomationResponse.parse(JSON.parse(JSON.stringify(value)))).toEqual(value);
    }
    const list = AutomationListResponse.parse({
      automations: [
        {
          automation: sampleAutomation,
          states: [
            {
              projectId: "p1",
              enabled: false,
              enabledOverride: null,
              paused: false,
              nextRunAt: ts,
              skipNextAt: null,
            },
          ],
          lastRun: run,
          path: null,
          readOnly: false,
        },
      ],
      errors: [{ path: "/x.md", message: "Missing YAML frontmatter" }],
    });
    expect(list.automations[0]?.states[0]?.nextRunAt).toBe(ts);
    expect(
      TriageReport.safeParse({ issueNumber: 1, decision: "maybe", summary: "x" }).success,
    ).toBe(false);
    expect(
      TriageDecisionResponse.parse({
        item: {
          id: "triage:p1:1",
          kind: "triage",
          status: "dismissed",
          title: "Should I take this on? #1",
          body: null,
          projectId: "p1",
          sessionId: null,
          threadId: null,
          itemId: null,
          requestId: null,
          issue: { number: 1, url: "https://github.com/a/b/issues/1" },
          pr: null,
          automationRunId: null,
          createdAt: ts,
          updatedAt: ts,
          resolvedAt: ts,
          resolution: { decision: "decline" },
        },
        start: null,
      }).start,
    ).toBeNull();
  });
});

describe("ListTemplatesQuery", () => {
  it("round-trips with and without a project", () => {
    for (const q of [{}, { projectId: "p1" }]) {
      expect(ListTemplatesQuery.parse(JSON.parse(JSON.stringify(q)))).toEqual(q);
    }
    expect(ListTemplatesQuery.safeParse({ projectId: "" }).success).toBe(false);
  });
});
