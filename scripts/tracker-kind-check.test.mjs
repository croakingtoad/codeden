import { describe, expect, it } from "vitest";
import { CODE_HOST_SITES, kindChecks, unlistedChecks } from "./tracker-kind-check.mjs";

describe("tracker kind check (FR-S10)", () => {
  it("finds no kind === github issue-behaviour site outside the GitHub adapter", () => {
    const { unlisted, stale } = unlistedChecks(kindChecks());
    expect(unlisted).toEqual([]);
    expect(stale).toEqual([]);
  });

  it("flags a site in an unlisted file and a listed file that gained one", () => {
    const listed = { "a.ts": [1, "code host"] };
    const site = (file, line) => ({ file, line, text: 'project.kind === "github"' });
    const { unlisted } = unlistedChecks(
      [site("a.ts", 1), site("a.ts", 9), site("b.ts", 2)],
      listed,
    );
    expect(unlisted.map((s) => `${s.file}:${s.line}`)).toEqual(["a.ts:1", "a.ts:9", "b.ts:2"]);
  });

  it("reports a listed file whose code-host checks are gone", () => {
    expect(unlistedChecks([], { "a.ts": [1, "code host"] }).stale).toEqual(["a.ts"]);
  });

  it("never lists the adapter, whose checks need no entry", () => {
    const adapter = Object.keys(CODE_HOST_SITES).filter((f) => f.includes("/trackers/github/"));
    expect(adapter).toEqual([]);
  });
});
