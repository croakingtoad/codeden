import type { FactoryItem } from "@codeden/contracts";
import { afterEach, describe, expect, it } from "vitest";
import {
  DOCUMENTS_UNREAD_LINE,
  DOCUMENTS_UNREAD_NOTE,
} from "../src/services/factory/prompts-documents";
import { MemorySecretStore } from "../src/services/secrets";
import { ItsaplanTracker } from "../src/services/trackers/itsaplan/tracker";
import type { LinkedDocument, TrackerDocument } from "../src/services/trackers/types";
import { FAKE_ITSAPLAN_URL, FakeItsaplan, itsaplanProject } from "./fakes/itsaplan";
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
    // CDEN-176: the gap is said where people look, not only in the server log.
    expect(brief(item)).toContain(DOCUMENTS_UNREAD_LINE);
    expect(item.note).toBe(DOCUMENTS_UNREAD_NOTE);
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
        spec: true,
      },
    ]);
    const comment = env.gh.comments.filter((c) => c.number === feat.number).at(-1)?.body ?? "";
    expect(comment).toContain(
      `Spec: [Spec: ${item.issue?.key} Add CSV export](https://plan.example/team/CDEN/docs/9)`,
    );
    expect(comment).not.toContain("<details><summary>Spec</summary>");
  });
});

/**
 * CDEN-180: the factory's spec Doc on a real itsaplan adapter (over the fake), under an epic with
 * a PRD. Every factory issue maps to the same itsaplan leaf.
 */
function withItsaplan() {
  const fake = new FakeItsaplan();
  const secrets = new MemorySecretStore();
  void secrets.set("itsaplan.token", fake.key);
  const tracker = new ItsaplanTracker({
    secrets,
    savedBaseUrl: () => FAKE_ITSAPLAN_URL,
    fetch: fake.fetch,
  });
  const project = itsaplanProject(fake);
  const epic = fake.addIssue({ title: "Epic" });
  const leaf = fake.addIssue({ title: "Leaf" });
  fake.touch(leaf.id, (i) => (i.parentId = epic.id));
  fake.addDocument("PRD: Export", "Exports are CSV only.", [epic.id]);
  const ref = { number: leaf.sequenceNumber, key: `${fake.projectKey}-${leaf.sequenceNumber}` };
  Object.assign(env.gh, {
    linkedDocuments: () => tracker.linkedDocuments(project, ref),
    attachDocument: (
      _p: string,
      _n: number,
      doc: { title: string; content: string; spec?: boolean },
    ) => tracker.attachDocument(project, ref, doc),
  });
  return {
    fake,
    specs: () => fake.documents.filter((d) => d.title.startsWith("Spec:")),
    docs: () => tracker.linkedDocuments(project, ref),
  };
}

describe("one current spec Doc per issue (CDEN-180)", () => {
  async function twoRounds() {
    env.factory.setMode(env.project.id, {
      mode: "software_factory",
      limits: env.project.factoryLimits,
      tuning: { specApproval: true },
    });
    const feat = env.gh.openIssue({
      projectId: env.project.id,
      title: "Add CSV export",
      author: "codeden",
      labels: ["enhancement"],
    });
    await tick();
    const item = byIssue(feat.number);
    await analyze(item);
    await env.setStatus(builderOf(item).id, "idle");
    await env.factory.decideSpec(env.project.id, item.id, {
      decision: "request_changes",
      feedback: "Also offer JSON",
    });
    await tick();
    const res = await env.factory.submitAnalysis(builderOf(item), {
      decision: "implement",
      summary: "Revised",
      spec: "Export as CSV or JSON",
      acceptanceCriteria: ["Export offers JSON"],
    });
    return { item: byIssue(feat.number), res, feat };
  }

  it("updates the spec Doc on a revision, and the next brief carries it once beside the PRD", async () => {
    env = createFactoryEnv();
    const { specs, docs: read } = withItsaplan();
    const { item, res } = await twoRounds();
    expect(res.recorded).toBe(true);
    expect(specs()).toEqual([
      expect.objectContaining({
        content: "Export as CSV or JSON\n\n## Acceptance criteria\n\n- Export offers JSON",
        version: 2,
      }),
    ]);
    // A rebuild's brief: the documents the loop reads for it (`briefDocuments`).
    const docs = await read();
    expect(docs.map((d) => d.title)).toEqual([
      `Spec: ${item.issue?.key} Add CSV export`,
      "PRD: Export",
    ]);
    expect(docs.map((d) => d.content).join("\n")).not.toContain("downloads CSV");
  });

  it("posts a revision of a locked spec Doc as a new Doc, and the next brief carries only it (CDEN-197)", async () => {
    env = createFactoryEnv();
    const { fake, specs, docs: read } = withItsaplan();
    const add = fake.addDocument.bind(fake);
    // A person locks the first spec Doc once it is posted: the revision's PATCH would get a 409.
    fake.addDocument = (title, content, issueIds, archived) => {
      const first = title.startsWith("Spec:") && specs().length === 0;
      return Object.assign(add(title, content, issueIds, archived), { locked: first });
    };
    const { res } = await twoRounds();
    expect(res.recorded).toBe(true);
    expect(specs()).toEqual([
      expect.objectContaining({ locked: true, version: 1 }),
      expect.objectContaining({ content: expect.stringContaining("Export as CSV or JSON") }),
    ]);
    const docs = await read();
    expect(docs.map((d) => d.content).join("\n")).toContain("Export as CSV or JSON");
    expect(docs.map((d) => d.content).join("\n")).not.toContain("downloads CSV");
  });

  it("logs a failed spec Doc and still records the revised analysis", async () => {
    env = createFactoryEnv();
    const { fake } = withItsaplan();
    const add = fake.addDocument.bind(fake);
    // The first spec Doc is locked once posted, and posting another fails.
    fake.addDocument = (title, content, issueIds, archived) => {
      const spec = title.startsWith("Spec:");
      if (spec && fake.documents.some((d) => d.title.startsWith("Spec:"))) {
        throw new Error("itsaplan unreachable");
      }
      return Object.assign(add(title, content, issueIds, archived), { locked: spec });
    };
    const { res, feat } = await twoRounds();
    expect(res.recorded).toBe(true);
    expect(env.logs.some((l) => l.startsWith("factory: spec document:"))).toBe(true);
    const comment = env.gh.comments.filter((c) => c.number === feat.number).at(-1)?.body ?? "";
    expect(comment).toContain("<details><summary>Spec</summary>\n\nExport as CSV or JSON");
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
