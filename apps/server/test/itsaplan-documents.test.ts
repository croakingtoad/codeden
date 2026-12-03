import { describe, expect, it } from "vitest";
import { MemorySecretStore } from "../src/services/secrets";
import { GITHUB_CAPABILITIES } from "../src/services/trackers/github/tracker";
import { ITSAPLAN_CAPABILITIES, ItsaplanTracker } from "../src/services/trackers/itsaplan/tracker";
import { FAKE_ITSAPLAN_URL, FakeItsaplan, itsaplanProject } from "./fakes/itsaplan";

/**
 * CDEN-45 (FR-L10): the itsaplan adapter reads the Docs linked to an issue and its ancestors
 * (`GET /projects/:key/documents/for-issue/:issueId`, then each document), and posts a spec as a
 * new Doc linked to the issue. Sync never reads documents (NFR-2); GitHub has none (NFR-3).
 */

function adapter(fake: FakeItsaplan): ItsaplanTracker {
  const secrets = new MemorySecretStore();
  void secrets.set("itsaplan.token", fake.key);
  return new ItsaplanTracker({ secrets, savedBaseUrl: () => FAKE_ITSAPLAN_URL, fetch: fake.fetch });
}

describe("itsaplan linked documents (CDEN-45)", () => {
  it("reads the leaf's documents, then its ancestors', each once, skipping archived ones", async () => {
    const fake = new FakeItsaplan();
    const tracker = adapter(fake);
    const project = itsaplanProject(fake);
    const epic = fake.addIssue({ title: "Epic" });
    const story = fake.addIssue({ title: "Story" });
    const leaf = fake.addIssue({ title: "Leaf" });
    fake.touch(story.id, (i) => (i.parentId = epic.id));
    fake.touch(leaf.id, (i) => (i.parentId = story.id));
    const prd = fake.addDocument("PRD", "The plan", [epic.id, leaf.id]);
    const adr = fake.addDocument("ADR 7", "Use streams", [story.id]);
    fake.addDocument("Old spec", "Stale", [leaf.id], true);
    const key = (n: number) => `${fake.projectKey}-${n}`;
    const team = fake.project.project.teamRef;

    const docs = await tracker.linkedDocuments(project, {
      number: leaf.sequenceNumber,
      key: key(leaf.sequenceNumber),
    });

    expect(docs).toEqual([
      {
        title: "PRD",
        url: `${FAKE_ITSAPLAN_URL}/${team}/${fake.projectKey}/docs/${prd.id}`,
        content: "The plan",
        issueKey: key(leaf.sequenceNumber),
      },
      {
        title: "ADR 7",
        url: `${FAKE_ITSAPLAN_URL}/${team}/${fake.projectKey}/docs/${adr.id}`,
        content: "Use streams",
        issueKey: key(story.sequenceNumber),
      },
    ]);
  });

  it("posts a spec as a new Doc linked to the issue", async () => {
    const fake = new FakeItsaplan();
    const tracker = adapter(fake);
    const project = itsaplanProject(fake);
    const leaf = fake.addIssue({ title: "Leaf" });
    const ref = { number: leaf.sequenceNumber, key: `${fake.projectKey}-${leaf.sequenceNumber}` };

    const posted = await tracker.attachDocument(project, ref, { title: "Spec", content: "Do it" });

    const doc = fake.documents.at(-1);
    expect(doc).toMatchObject({ title: "Spec", content: "Do it", issueIds: [leaf.id] });
    expect(posted).toEqual({
      title: "Spec",
      url: `${FAKE_ITSAPLAN_URL}/${fake.project.project.teamRef}/${fake.projectKey}/docs/${doc?.id}`,
    });
    expect(await tracker.linkedDocuments(project, ref)).toMatchObject([{ title: "Spec" }]);
  });

  it("updates the issue's spec Doc in place for a revision, so a brief carries one spec (CDEN-180)", async () => {
    const fake = new FakeItsaplan();
    const tracker = adapter(fake);
    const project = itsaplanProject(fake);
    const epic = fake.addIssue({ title: "Epic" });
    const leaf = fake.addIssue({ title: "Leaf" });
    fake.touch(leaf.id, (i) => (i.parentId = epic.id));
    fake.addDocument("PRD", "The plan", [epic.id]);
    const ref = { number: leaf.sequenceNumber, key: `${fake.projectKey}-${leaf.sequenceNumber}` };
    const replaces = `Spec: ${ref.key} `;

    const first = await tracker.attachDocument(project, ref, {
      title: `${replaces}Leaf`,
      content: "v1",
      replaces,
    });
    const second = await tracker.attachDocument(project, ref, {
      title: `${replaces}Leaf renamed`,
      content: "v2",
      replaces,
    });

    expect(second.url).toBe(first.url);
    expect(fake.documents.filter((d) => d.title.startsWith("Spec:"))).toEqual([
      expect.objectContaining({ title: `${replaces}Leaf renamed`, content: "v2", version: 2 }),
    ]);
    expect(await tracker.linkedDocuments(project, ref)).toMatchObject([
      { title: `${replaces}Leaf renamed`, content: "v2" },
      { title: "PRD", content: "The plan" },
    ]);
  });

  it("fails the update of a locked spec Doc without posting another (CDEN-180)", async () => {
    const fake = new FakeItsaplan();
    const tracker = adapter(fake);
    const project = itsaplanProject(fake);
    const leaf = fake.addIssue({ title: "Leaf" });
    const ref = { number: leaf.sequenceNumber, key: `${fake.projectKey}-${leaf.sequenceNumber}` };
    const replaces = `Spec: ${ref.key} `;
    const old = fake.addDocument(`${replaces}Leaf`, "v1", [leaf.id]);
    old.locked = true;

    await expect(
      tracker.attachDocument(project, ref, { title: `${replaces}Leaf`, content: "v2", replaces }),
    ).rejects.toThrow();
    expect(fake.documents).toEqual([expect.objectContaining({ content: "v1", version: 1 })]);
  });

  it("never reads documents while syncing (NFR-2)", async () => {
    const fake = new FakeItsaplan();
    const tracker = adapter(fake);
    const project = itsaplanProject(fake);
    const leaf = fake.addIssue({ title: "Leaf" });
    fake.addDocument("PRD", "The plan", [leaf.id]);
    const first = await tracker.sync(project, null);
    fake.touch(leaf.id);
    await tracker.sync(project, first.cursor);
    expect(fake.requests.filter((r) => r.includes("/documents"))).toEqual([]);
  });

  it("is a capability of itsaplan, not of GitHub (NFR-3)", () => {
    expect(ITSAPLAN_CAPABILITIES.documents).toBe(true);
    expect(GITHUB_CAPABILITIES.documents).toBeUndefined();
  });
});
