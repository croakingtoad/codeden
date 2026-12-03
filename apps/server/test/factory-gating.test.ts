import { afterEach, describe, expect, it } from "vitest";
import type { ServiceError } from "../src/services/errors";
import { createFactoryEnv, type FactoryEnv } from "./support/factory-env";

/**
 * CDEN-38 (FR-A3): the software and dark factory need a GitHub code host and an issue tracker of
 * any kind, not a GitHub-tracked project. Either missing gives its own code and `needs` reason.
 */

let env: FactoryEnv;
afterEach(() => env?.close());

const ITSAPLAN = {
  kind: "itsaplan",
  baseUrl: "https://plan.test",
  projectKey: "TT",
  identity: { itsaplanUserId: "u1", username: "codeden", actsAs: "pm" },
  missingLabels: "create",
};

const enter = () =>
  env.factory.setMode(env.project.id, {
    mode: "software_factory",
    limits: env.project.factoryLimits,
  });

function code(fn: () => unknown): string {
  try {
    fn();
  } catch (error) {
    return (error as ServiceError).code;
  }
  return "ok";
}

async function codeAsync(fn: () => Promise<unknown>): Promise<string> {
  try {
    await fn();
  } catch (error) {
    return (error as ServiceError).code;
  }
  return "ok";
}

describe("factory gating (CDEN-38)", () => {
  it("lets a GitHub project with GitHub Issues in, as before", async () => {
    env = createFactoryEnv();
    expect(env.updateProject({}).tracker).toEqual({ kind: "github" });
    expect((await env.factory.status(env.project.id)).needs).toBeNull();
    expect(code(enter)).toBe("ok");
  });

  it("lets an itsaplan-tracked project with a GitHub code host in", async () => {
    env = createFactoryEnv();
    env.updateProject({ tracker: ITSAPLAN } as never);
    expect((await env.factory.status(env.project.id)).needs).toBeNull();
    expect(code(enter)).toBe("ok");
  });

  it("needs a tracker: tracker_required, and the status says so", async () => {
    env = createFactoryEnv();
    env.updateProject({ tracker: null });
    expect((await env.factory.status(env.project.id)).needs).toBe("tracker");
    expect(code(enter)).toBe("tracker_required");
    const issue = env.gh.openIssue({ projectId: env.project.id, title: "Fix", author: "codeden" });
    env.updateProject({ autonomyMode: "software_factory" });
    expect(
      await codeAsync(() => env.factory.hold(env.project.id, { issueNumber: issue.number }, "pm")),
    ).toBe("tracker_required");
  });

  it("needs a GitHub code host first: code_host_required, whatever the tracker", async () => {
    env = createFactoryEnv();
    env.gh.githubProjects.clear();
    expect((await env.factory.status(env.project.id)).needs).toBe("code_host");
    expect(code(enter)).toBe("code_host_required");
    env.updateProject({ tracker: null });
    expect((await env.factory.status(env.project.id)).needs).toBe("code_host");
    expect(code(enter)).toBe("code_host_required");
  });
});
