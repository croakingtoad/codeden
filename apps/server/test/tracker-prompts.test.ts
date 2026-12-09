import { type Automation, type AutomationTemplate, TriagePolicy } from "@codeden/contracts";
import { describe, expect, it } from "vitest";
import { codedenSystemPrompt, type PromptSession } from "../src/mcp/prompt";
import {
  findTemplatesDir,
  readAutomationDir,
  toTemplate,
} from "../src/services/automations/templates";
import { issueSessionPrompt, triageRequestText } from "../src/services/automations/triage-prompts";
import { rolePrompt } from "../src/services/orchestration/prompts";

/**
 * CDEN-37 (FR-A1, FR-A2): agents and the PM use CodeDen's issue tools, never `gh issue`, and the
 * prompts name the project's tracker. GitHub Issues projects keep their wording.
 */

const ITSAPLAN = {
  kind: "itsaplan" as const,
  baseUrl: "https://plan.test",
  projectKey: "CDEN",
  identity: { itsaplanUserId: "u1", username: "codeden", actsAs: "pm" as const },
  missingLabels: "create" as const,
};

const builtins = () => {
  const { files } = readAutomationDir(findTemplatesDir() ?? "");
  return new Map(files.map((f) => [f.parsed.id, toTemplate(f, "builtin")]));
};

const body = (t: AutomationTemplate | undefined) =>
  t?.action.type === "start_session" ? t.action.prompt : "";

describe("built-in templates (FR-A2)", () => {
  it("file and update issues with create_issue / comment_on_issue, never gh issue", () => {
    const byId = builtins();
    for (const id of ["test-coverage", "ui-review", "security-audit", "dependency-updates"]) {
      const prompt = body(byId.get(id));
      expect(prompt, id).toContain("`create_issue`");
      expect(prompt, id).toContain("`comment_on_issue`");
      expect(prompt, id).not.toMatch(/gh issue/);
    }
    for (const t of byId.values()) expect(body(t), t.id).not.toMatch(/gh issue/);
  });

  it("say what each needs: triage a tracker, the stale PR follow-up a code host, the rest nothing", () => {
    const needs = Object.fromEntries(
      [...builtins().values()].map((t) => [t.id, [t.requiresCodeHost, t.requiresTracker]]),
    );
    expect(needs).toEqual({
      "dependency-updates": [false, false],
      "issue-triage": [false, true],
      "refactor-sweep": [false, false],
      "security-audit": [false, false],
      "stale-pr-follow-up": [true, false],
      "test-coverage": [false, false],
      "ui-review": [false, false],
    });
  });
});

describe("triage texts per tracker", () => {
  const github = { number: 42, title: "Bug 42", url: "https://github.com/acme/widgets/issues/42" };
  const itsaplan = {
    number: 12,
    title: "Bug 12",
    url: "https://plan.test/CDEN-12",
    key: "CDEN-12",
    tracker: "itsaplan" as const,
  };
  const request = (issue: typeof github) =>
    triageRequestText({
      automation: { name: "Issue triage", action: { type: "triage" } } as unknown as Automation,
      run: { id: "run-1" },
      issue,
      policy: TriagePolicy.parse({}),
      canStart: false,
    });

  it("keeps the GitHub wording and reads the issue with get_issue, not gh", () => {
    expect(request(github)).toContain("New issue #42: Bug 42");
    const brief = issueSessionPrompt(github, "Clear bug.");
    expect(brief.startsWith("Resolve GitHub issue #42: Bug 42")).toBe(true);
    expect(brief).toContain("`get_issue` tool (number 42)");
    expect(brief).not.toContain("gh issue");
  });

  it("names an itsaplan issue by its key and gives the number the tools take", () => {
    expect(request(itsaplan)).toContain("New issue CDEN-12 (number 12): Bug 12");
    const brief = issueSessionPrompt(itsaplan, "Clear bug.");
    expect(brief.startsWith("Resolve issue CDEN-12: Bug 12")).toBe(true);
    expect(brief).not.toContain("GitHub");
    expect(brief).toContain("`get_issue` tool (number 12)");
    expect(brief).not.toContain("gh issue");
  });
});

describe("PM prompt per tracker", () => {
  const pm = {
    role: "pm",
    startedBy: "user",
    worktreePath: null,
    autonomy: "auto",
  } as never as PromptSession;

  it("keeps the GitHub Issues wording, which is also the default", () => {
    const text = rolePrompt("pm", { tracker: { kind: "github" } });
    expect(text).toContain("You triage its GitHub issues, plan work");
    expect(text).toContain("- GitHub: `list_issues`");
    expect(text).toBe(rolePrompt("pm"));
  });

  it("names itsaplan instead of GitHub (CDEN-81 finding)", () => {
    const text = codedenSystemPrompt(pm, { kind: "github", tracker: ITSAPLAN });
    expect(text).toContain("You triage its issues in itsaplan, plan work");
    expect(text).toContain("- Issues (itsaplan): `list_issues`");
    expect(text).not.toContain("GitHub issues");
  });

  it("drops triage for a project without a tracker", () => {
    const text = rolePrompt("pm", { tracker: null });
    expect(text).toContain("You manage one project. You plan work");
    expect(text).not.toContain("triage its");
    expect(text).not.toContain("{{");
  });

  it("tells only the itsaplan PM when to break an issue down with plan_epic (CDEN-188)", () => {
    const text = codedenSystemPrompt(pm, { kind: "github", tracker: ITSAPLAN });
    expect(text).toContain("`create_issue`, `plan_epic`.");
    expect(text).toContain("- Breakdowns: for an epic with no children");
    expect(text).toContain("waits in the inbox for the user's approval");
    expect(rolePrompt("pm")).not.toContain("plan_epic");
    expect(rolePrompt("pm", { tracker: null })).not.toContain("plan_epic");
  });
});
