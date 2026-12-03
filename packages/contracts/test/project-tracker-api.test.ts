import { describe, expect, it } from "vitest";
import {
  ItsaplanProjectsResponse,
  ProjectTracker,
  ProjectTrackerResponse,
  SetProjectTrackerRequest,
  trackerOptions,
} from "../src";

const identity = { itsaplanUserId: "u1", username: "codeden", actsAs: "pm" as const };
/** An itsaplan tracker as PR B stored it, before the CDEN-31 options. */
const oldTracker = {
  kind: "itsaplan" as const,
  baseUrl: "https://plan.test/api",
  projectKey: "CDEN",
  identity,
  missingLabels: "skip" as const,
};

describe("project tracker contracts (CDEN-31)", () => {
  it("round-trips requests and responses", () => {
    const tracker = {
      ...oldTracker,
      projectRef: "team.CDEN",
      typeOverrides: { Story: "feature" as const },
      workAheadOfPhase: true,
      advancePhasesAutomatically: false,
    };
    const values = [
      [SetProjectTrackerRequest, { tracker: null, confirmReset: false }],
      [SetProjectTrackerRequest, { tracker: { kind: "github" }, confirmReset: true }],
      [
        SetProjectTrackerRequest,
        {
          tracker: { kind: "itsaplan", projectKey: "ops.CDEN", typeOverrides: { Spike: "task" } },
          confirmReset: false,
        },
      ],
      [
        SetProjectTrackerRequest,
        {
          tracker: { kind: "itsaplan", projectKey: "CDEN", actsAs: "orchestrator" },
          confirmReset: false,
        },
      ],
      [ProjectTrackerResponse, { tracker, availability: { state: "ready" } }],
      [
        ProjectTrackerResponse,
        {
          tracker: oldTracker,
          availability: { state: "unavailable", reason: "itsaplan_url_mismatch", message: "m" },
        },
      ],
      [
        ProjectTrackerResponse,
        {
          tracker: oldTracker,
          availability: {
            state: "unavailable",
            reason: "itsaplan_project_ambiguous",
            message: "m",
          },
        },
      ],
      [
        ProjectTrackerResponse,
        {
          tracker: oldTracker,
          availability: { state: "unavailable", reason: "itsaplan_unreadable", message: "m" },
        },
      ],
      [
        ItsaplanProjectsResponse,
        { projects: [{ key: "CDEN", ref: "team.CDEN", name: "CodeDen", teamName: "Team" }] },
      ],
    ] as const;
    for (const [schema, value] of values) {
      expect(schema.parse(JSON.parse(JSON.stringify(value)))).toEqual(value);
    }
  });

  it("defaults confirmReset to false and refuses unknown types and empty keys", () => {
    expect(SetProjectTrackerRequest.parse({ tracker: null })).toEqual({
      tracker: null,
      confirmReset: false,
    });
    expect(() =>
      SetProjectTrackerRequest.parse({
        tracker: { kind: "itsaplan", projectKey: "CDEN", typeOverrides: { Story: "epic" } },
      }),
    ).toThrow();
    expect(() =>
      SetProjectTrackerRequest.parse({ tracker: { kind: "itsaplan", projectKey: " " } }),
    ).toThrow();
    expect(() =>
      SetProjectTrackerRequest.parse({
        tracker: { kind: "itsaplan", projectKey: "CDEN", actsAs: "reviewer" },
      }),
    ).toThrow();
  });

  it("parses trackers stored before the options existed, and fills their defaults", () => {
    expect(ProjectTracker.parse(oldTracker)).toEqual(oldTracker);
    expect(trackerOptions(oldTracker)).toEqual({
      missingLabels: "skip",
      typeOverrides: {},
      workAheadOfPhase: false,
      advancePhasesAutomatically: false,
    });
    expect(trackerOptions({ kind: "github" })).toMatchObject({ missingLabels: "create" });
  });
});
