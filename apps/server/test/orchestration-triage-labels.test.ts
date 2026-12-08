import { describe, expect, it } from "vitest";
import { TrackerIssuesPort } from "../src/services/orchestration/issues-port";
import { MemorySecretStore } from "../src/services/secrets";
import { ItsaplanTracker } from "../src/services/trackers/itsaplan/tracker";
import { TrackerRegistry } from "../src/services/trackers/registry";
import {
  FAKE_ITSAPLAN_URL,
  FakeItsaplan,
  itsaplanProject,
  itsaplanTracker,
} from "./fakes/itsaplan";

/**
 * CDEN-276 (FR-F1): orchestration triage writes labels by the project's `missingLabels` setting,
 * as the factory port does: a project set to skip missing labels gets none created.
 */
describe("orchestration triage labels on an itsaplan project (FR-F1, missingLabels)", () => {
  function setup(missingLabels: "create" | "skip") {
    const plan = new FakeItsaplan();
    const secrets = new MemorySecretStore();
    void secrets.set("itsaplan.token", plan.key);
    const tracker = new ItsaplanTracker({
      secrets,
      savedBaseUrl: () => FAKE_ITSAPLAN_URL,
      fetch: plan.fetch,
    });
    const project = { ...itsaplanProject(plan), tracker: itsaplanTracker(plan, missingLabels) };
    const raw = plan.addIssue({ title: "Fix export" });
    const key = `${plan.projectKey}-${raw.sequenceNumber}`;
    const port = new TrackerIssuesPort(new TrackerRegistry([tracker]), {
      issues: () => [],
      issue: () => ({ key }),
    } as never);
    const labelNames = () =>
      raw.labelIds.map((id) => plan.project.labels.find((l) => l.id === id)?.name);
    return { plan, project, raw, port, labelNames };
  }

  it("creates no labels the project lacks when it is set to skip them", async () => {
    const { plan, project, raw, port, labelNames } = setup("skip");
    await port.triageIssue(project, raw.sequenceNumber, {
      decision: "ready",
      labels: ["triaged"],
    });
    expect(plan.requests.filter((r) => r.startsWith("POST") && r.includes("/labels"))).toEqual([]);
    expect(labelNames()).toEqual([]);
  });

  it("creates them when it is set to create them", async () => {
    const { project, raw, port, labelNames } = setup("create");
    await port.triageIssue(project, raw.sequenceNumber, {
      decision: "ready",
      labels: ["triaged"],
    });
    expect(labelNames()).toEqual(["triaged"]);
  });
});
