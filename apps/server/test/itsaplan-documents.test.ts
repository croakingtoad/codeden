import { describe, expect, it, vi } from "vitest";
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
    const prefix = `Spec: ${ref.key} `;

    const first = await tracker.attachDocument(project, ref, {
      title: `${prefix}Leaf`,
      content: "v1",
      spec: true,
    });
    const second = await tracker.attachDocument(project, ref, {
      title: `${prefix}Leaf renamed`,
      content: "v2",
      spec: true,
    });

    expect(second.url).toBe(first.url);
    expect(fake.documents.filter((d) => d.title.startsWith("Spec:"))).toEqual([
      expect.objectContaining({
        title: `${prefix}Leaf renamed`,
        content: "v2",
        version: 2,
        metadata: { codedenSpec: ref.key },
      }),
    ]);
    expect(await tracker.linkedDocuments(project, ref)).toMatchObject([
      { title: `${prefix}Leaf renamed`, content: "v2" },
      { title: "PRD", content: "The plan" },
    ]);
  });

  it("leaves a locked spec Doc as it is and posts the revision as a new spec Doc (CDEN-197)", async () => {
    const fake = new FakeItsaplan();
    const tracker = adapter(fake);
    const project = itsaplanProject(fake);
    const leaf = fake.addIssue({ title: "Leaf" });
    const ref = { number: leaf.sequenceNumber, key: `${fake.projectKey}-${leaf.sequenceNumber}` };
    const title = `Spec: ${ref.key} Leaf`;
    const old = fake.addDocument(title, "v1", [leaf.id]);
    old.metadata = { codedenSpec: ref.key };
    old.locked = true;

    const posted = await tracker.attachDocument(project, ref, { title, content: "v2", spec: true });

    expect(old).toMatchObject({ content: "v1", version: 1 });
    const created = fake.documents.at(-1);
    expect(created).toMatchObject({
      content: "v2",
      issueIds: [leaf.id],
      metadata: { codedenSpec: ref.key },
    });
    expect(posted.url).toMatch(new RegExp(`/docs/${created?.id}$`));
    // The superseded spec no longer reaches a brief.
    expect(await tracker.linkedDocuments(project, ref)).toEqual([
      expect.objectContaining({ content: "v2" }),
    ]);

    // The next revision updates the new spec Doc, not the locked one, and posts no third.
    await tracker.attachDocument(project, ref, { title, content: "v3", spec: true });
    expect(fake.documents).toHaveLength(2);
    expect(created).toMatchObject({ content: "v3", version: 2 });
    expect(old).toMatchObject({ content: "v1", version: 1 });
  });

  it("re-reads a spec Doc edited between its read and its update, and updates it (CDEN-197)", async () => {
    const fake = new FakeItsaplan();
    const tracker = adapter(fake);
    const project = itsaplanProject(fake);
    const leaf = fake.addIssue({ title: "Leaf" });
    const ref = { number: leaf.sequenceNumber, key: `${fake.projectKey}-${leaf.sequenceNumber}` };
    const title = `Spec: ${ref.key} Leaf`;
    const spec = fake.addDocument(title, "v1", [leaf.id]);
    spec.metadata = { codedenSpec: ref.key };
    let edits = 0;
    fake.beforeDocumentPatch = (d) => {
      if (edits++ === 0) d.version += 1; // A person saves it first, once.
    };

    const posted = await tracker.attachDocument(project, ref, { title, content: "v2", spec: true });

    expect(edits).toBe(2);
    expect(fake.documents).toEqual([spec]);
    expect(spec).toMatchObject({ content: "v2", version: 3 });
    expect(posted.url).toMatch(new RegExp(`/docs/${spec.id}$`));
  });

  it("posts a new spec Doc when the old one changes under every update (CDEN-197)", async () => {
    const fake = new FakeItsaplan();
    const tracker = adapter(fake);
    const project = itsaplanProject(fake);
    const leaf = fake.addIssue({ title: "Leaf" });
    const ref = { number: leaf.sequenceNumber, key: `${fake.projectKey}-${leaf.sequenceNumber}` };
    const title = `Spec: ${ref.key} Leaf`;
    const old = fake.addDocument(title, "v1", [leaf.id]);
    old.metadata = { codedenSpec: ref.key };
    fake.beforeDocumentPatch = (d) => {
      if (d.id === old.id) d.version += 1;
    };

    await tracker.attachDocument(project, ref, { title, content: "v2", spec: true });

    expect(old.content).toBe("v1");
    expect(fake.documents).toHaveLength(2);
    expect(await tracker.linkedDocuments(project, ref)).toEqual([
      expect.objectContaining({ content: "v2" }),
    ]);
  });

  it("still fails on a Doc error other than a conflict (CDEN-197)", async () => {
    const fake = new FakeItsaplan();
    const tracker = adapter(fake);
    const project = itsaplanProject(fake);
    const leaf = fake.addIssue({ title: "Leaf" });
    const ref = { number: leaf.sequenceNumber, key: `${fake.projectKey}-${leaf.sequenceNumber}` };
    const title = `Spec: ${ref.key} Leaf`;
    const old = fake.addDocument(title, "v1", [leaf.id]);
    old.metadata = { codedenSpec: ref.key };
    fake.beforeDocumentPatch = () => {
      throw new Error("network down");
    };

    await expect(
      tracker.attachDocument(project, ref, { title, content: "v2", spec: true }),
    ).rejects.toThrow();
    expect(fake.documents).toEqual([old]);
  });

  it("leaves a person's Doc with a spec-like title alone and attaches its own (CDEN-195)", async () => {
    const fake = new FakeItsaplan();
    const tracker = adapter(fake);
    const project = itsaplanProject(fake);
    const leaf = fake.addIssue({ title: "Leaf" });
    const ref = { number: leaf.sequenceNumber, key: `${fake.projectKey}-${leaf.sequenceNumber}` };
    const mine = fake.addDocument(`Spec: ${ref.key} draft notes`, "My notes", [leaf.id]);
    const other = fake.addDocument("Spec: elsewhere", "Not mine", [leaf.id]);
    other.metadata = { codedenSpec: `${fake.projectKey}-999` };

    const posted = await tracker.attachDocument(project, ref, {
      title: `Spec: ${ref.key} Leaf`,
      content: "v1",
      spec: true,
    });

    expect(mine).toMatchObject({ title: `Spec: ${ref.key} draft notes`, content: "My notes" });
    expect(mine.version).toBe(1);
    expect(other).toMatchObject({ content: "Not mine", version: 1 });
    const created = fake.documents.at(-1);
    expect(created).toMatchObject({
      title: `Spec: ${ref.key} Leaf`,
      content: "v1",
      issueIds: [leaf.id],
      metadata: { codedenSpec: ref.key },
    });
    expect(posted.url).toMatch(new RegExp(`/docs/${created?.id}$`));
  });

  it("keeps the spec Doc's other metadata keys when it updates it (CDEN-239)", async () => {
    const fake = new FakeItsaplan();
    const tracker = adapter(fake);
    const project = itsaplanProject(fake);
    const leaf = fake.addIssue({ title: "Leaf" });
    const ref = { number: leaf.sequenceNumber, key: `${fake.projectKey}-${leaf.sequenceNumber}` };
    const title = `Spec: ${ref.key} Leaf`;
    const spec = fake.addDocument(title, "v1", [leaf.id]);
    spec.metadata = { codedenSpec: ref.key, other: 1 };

    await tracker.attachDocument(project, ref, { title, content: "v2", spec: true });

    expect(fake.documents).toEqual([spec]);
    expect(spec).toMatchObject({
      content: "v2",
      version: 2,
      metadata: { codedenSpec: ref.key, other: 1 },
    });
  });

  it("leaves an archived spec Doc alone and attaches a new one (CDEN-239)", async () => {
    const fake = new FakeItsaplan();
    const tracker = adapter(fake);
    const project = itsaplanProject(fake);
    const leaf = fake.addIssue({ title: "Leaf" });
    const ref = { number: leaf.sequenceNumber, key: `${fake.projectKey}-${leaf.sequenceNumber}` };
    const title = `Spec: ${ref.key} Leaf`;
    const archived = fake.addDocument(title, "v1", [leaf.id], true);
    archived.metadata = { codedenSpec: ref.key };

    const posted = await tracker.attachDocument(project, ref, { title, content: "v2", spec: true });

    expect(archived).toMatchObject({ content: "v1", version: 1, archived: true });
    expect(fake.documents).toHaveLength(2);
    const created = fake.documents.at(-1);
    expect(created).toMatchObject({
      title,
      content: "v2",
      issueIds: [leaf.id],
      metadata: { codedenSpec: ref.key },
    });
    expect(created?.id).not.toBe(archived.id);
    expect(posted.url).toMatch(new RegExp(`/docs/${created?.id}$`));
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

  it("skips a document whose response does not parse and still returns the others (CDEN-178)", async () => {
    const fake = new FakeItsaplan();
    const tracker = adapter(fake);
    const project = itsaplanProject(fake);
    const leaf = fake.addIssue({ title: "Leaf" });
    const good = fake.addDocument("PRD", "The plan", [leaf.id]);
    const bad = fake.addDocument("Broken", "x", [leaf.id]);
    (bad as { content?: string }).content = undefined;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    try {
      const docs = await tracker.linkedDocuments(project, {
        number: leaf.sequenceNumber,
        key: `${fake.projectKey}-${leaf.sequenceNumber}`,
      });

      expect(docs.map((d) => d.title)).toEqual(["PRD"]);
      expect(docs[0]?.url).toContain(`/docs/${good.id}`);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining(`document ${bad.id}`));
    } finally {
      warn.mockRestore();
    }
  });

  it("skips an issue whose document link list does not parse and still returns the others (CDEN-321)", async () => {
    const fake = new FakeItsaplan();
    const tracker = adapter(fake);
    const project = itsaplanProject(fake);
    const parent = fake.addIssue({ title: "Story" });
    const leaf = fake.addIssue({ title: "Leaf" });
    fake.touch(leaf.id, (i) => (i.parentId = parent.id));
    const good = fake.addDocument("PRD", "The plan", [leaf.id]);
    const bad = fake.addDocument("Broken", "x", [parent.id]);
    (bad as { title?: string }).title = undefined;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    try {
      const docs = await tracker.linkedDocuments(project, {
        number: leaf.sequenceNumber,
        key: `${fake.projectKey}-${leaf.sequenceNumber}`,
      });

      expect(docs.map((d) => d.title)).toEqual(["PRD"]);
      expect(docs[0]?.url).toContain(`/docs/${good.id}`);
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining(`links for issue ${fake.projectKey}-${parent.sequenceNumber}`),
      );
    } finally {
      warn.mockRestore();
    }
  });

  it("is a capability of itsaplan, not of GitHub (NFR-3)", () => {
    expect(ITSAPLAN_CAPABILITIES.documents).toBe(true);
    expect(GITHUB_CAPABILITIES.documents).toBeUndefined();
  });
});
