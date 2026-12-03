import type { FactoryItem } from "@codeden/contracts";
import { afterEach, describe, expect, it } from "vitest";
import type { LinkedDocument, TrackerDocument } from "../src/services/trackers/types";
import { createFactoryEnv, type FactoryEnv } from "./support/factory-env";

/**
 * CDEN-45 (FR-L10): a builder's brief carries the documents linked to its issue and the issues
 * above it, read when the brief is built (NFR-2); a feature's spec is posted as a linked document
 * where the tracker has documents. A tracker without them (GitHub) keeps today's brief and spec
 * comment (NFR-3).
 */

let env: FactoryEnv;
afterEach(() => env?.close());

const enable = () =>
  env.factory.setMode(env.project.id, {
    mode: "software_factory",
    limits: env.project.factoryLimits,
  });
const tick = () => env.factory.tick(env.project.id);
const byIssue = (number: number) =>
  env.factory.data.items(env.project.id).find((i) => i.issue?.number === number) as FactoryItem;
const brief = (item: FactoryItem) =>
  env.starts.filter((s) => s.workKey === item.workKey).at(-1)?.input?.text ?? "";
const builderOf = (item: FactoryItem) =>
  env.repo.get(byIssue(item.issue?.number ?? 0).builderSessionId as string);

const PRD: LinkedDocument = {
  title: "PRD: Export",
  url: "https://plan.example/team/CDEN/docs/4",
  content: "Exports are CSV only.",
  issueKey: "CDEN-1",
};

/** The tracker has documents: what the itsaplan port does, scripted. */
function withDocuments(docs: LinkedDocument[] | Error) {
  const reads: number[] = [];
  const posted: Array<{ number: number; title: string; content: string }> = [];
  Object.assign(env.gh, {
    linkedDocuments: async (_projectId: string, number: number) => {
      reads.push(number);
      if (docs instanceof Error) throw docs;
      return docs;
    },
    attachDocument: async (
      _projectId: string,
      number: number,
      doc: { title: string; content: string },
    ): Promise<TrackerDocument> => {
      posted.push({ number, ...doc });
      return { title: doc.title, url: "https://plan.example/team/CDEN/docs/9" };
    },
  });
  return { reads, posted };
}

async function analyze(item: FactoryItem) {
  return env.factory.submitAnalysis(builderOf(item), {
    decision: "implement",
    summary: "Not there yet",
    spec: "An Export button that downloads CSV",
    acceptanceCriteria: ["Export downloads a CSV"],
  });
}

describe("linked documents in builder briefs (CDEN-45)", () => {
  it("puts the leaf's and its ancestors' documents beside the vision, read once at brief time", async () => {
    env = createFactoryEnv();
    const { reads } = withDocuments([
      PRD,
      {
        ...PRD,
        title: "ADR 7",
        url: "https://plan.example/team/CDEN/docs/7",
        content: "Use streams.",
        issueKey: "CDEN-2",
      },
    ]);
    enable();
    const feat = env.gh.openIssue({
      projectId: env.project.id,
      title: "Add CSV export",
      author: "codeden",
      labels: ["enhancement"],
    });
    await tick();
    const item = byIssue(feat.number);
    expect(item.stage).toBe("building");
    const text = brief(item);
    expect(text.indexOf("</vision>")).toBeLessThan(text.indexOf("<documents>"));
    expect(text).toContain(
      "## PRD: Export (linked to CDEN-1): https://plan.example/team/CDEN/docs/4",
    );
    expect(text).toContain("Exports are CSV only.");
    expect(text).toContain("## ADR 7 (linked to CDEN-2)");
    // NFR-2: read when the brief is built, not on every tick.
    await tick();
    await tick();
    expect(reads).toEqual([feat.number]);
  });

  it("starts the builder without documents when they can't be read", async () => {
    env = createFactoryEnv();
    withDocuments(new Error("itsaplan is down"));
    enable();
    const feat = env.gh.openIssue({
      projectId: env.project.id,
      title: "Add CSV export",
      author: "codeden",
      labels: ["enhancement"],
    });
    await tick();
    const item = byIssue(feat.number);
    expect(item.stage).toBe("building");
    expect(brief(item)).not.toContain("<documents>");
  });

  it("posts the spec as a linked document and links it from the comment", async () => {
    env = createFactoryEnv();
    const { posted } = withDocuments([]);
    enable();
    const feat = env.gh.openIssue({
      projectId: env.project.id,
      title: "Add CSV export",
      author: "codeden",
      labels: ["enhancement"],
    });
    await tick();
    const item = byIssue(feat.number);
    expect(brief(item)).not.toContain("<documents>");
    await analyze(item);
    expect(posted).toEqual([
      {
        number: feat.number,
        title: `Spec: ${item.issue?.key} Add CSV export`,
        content:
          "An Export button that downloads CSV\n\n## Acceptance criteria\n\n- Export downloads a CSV",
      },
    ]);
    const comment = env.gh.comments.filter((c) => c.number === feat.number).at(-1)?.body ?? "";
    expect(comment).toContain(
      `Spec: [Spec: ${item.issue?.key} Add CSV export](https://plan.example/team/CDEN/docs/9)`,
    );
    expect(comment).not.toContain("<details><summary>Spec</summary>");
  });
});

describe("GitHub keeps today's brief and spec comment (NFR-3)", () => {
  it("has no documents block and comments the spec", async () => {
    env = createFactoryEnv();
    enable();
    const feat = env.gh.openIssue({
      projectId: env.project.id,
      title: "Add CSV export",
      author: "codeden",
      labels: ["enhancement"],
    });
    await tick();
    const item = byIssue(feat.number);
    expect(brief(item)).not.toContain("<documents>");
    await analyze(item);
    const comment = env.gh.comments.filter((c) => c.number === feat.number).at(-1)?.body ?? "";
    expect(comment).toContain(
      "<details><summary>Spec</summary>\n\nAn Export button that downloads CSV\n\n</details>",
    );
  });
});
