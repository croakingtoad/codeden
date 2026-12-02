import { describe, expect, it } from "vitest";
import {
  CODE_HOST_SITES,
  githubConstants,
  kindChecks,
  siteLines,
  unlistedChecks,
} from "./tracker-kind-check.mjs";

describe("tracker kind check (FR-S10)", () => {
  it("finds no kind === github issue-behaviour site outside the GitHub adapter", () => {
    const { unlisted, stale } = unlistedChecks(kindChecks());
    expect(unlisted).toEqual([]);
    expect(stale).toEqual([]);
  });

  it("finds comparisons, constants and switch cases on a kind", () => {
    const text = [
      'const GITHUB_KIND = "github" as const;',
      'if (project.tracker?.kind === "github") a();',
      "if (kind !== GITHUB_KIND) b();",
      "switch (x.kind) {",
      '  case "github":',
      "}",
      "switch (mode) {",
      '  case "github":',
      "}",
      'const label = name === "github";',
    ].join("\n");
    const consts = githubConstants(text);
    expect(consts).toEqual(["GITHUB_KIND"]);
    expect(siteLines(text, consts).map((s) => s.line)).toEqual([2, 3, 5]);
  });

  it("matches allowed sites by line, so swapping one for another fails", () => {
    const listed = { "a.ts": [['return p.kind === "github";', "code host"]] };
    const site = (text) => ({ file: "a.ts", line: 1, text });
    expect(unlistedChecks([site('return p.kind === "github";')], listed).unlisted).toEqual([]);
    const swapped = unlistedChecks([site('if (p.kind === "github") syncIssues();')], listed);
    expect(swapped.unlisted.map((s) => s.text)).toEqual(['if (p.kind === "github") syncIssues();']);
    expect(swapped.stale).toEqual(['a.ts: return p.kind === "github";']);
  });

  it("never lists the adapter, whose checks need no entry", () => {
    const adapter = Object.keys(CODE_HOST_SITES).filter((f) => f.includes("/trackers/github/"));
    expect(adapter).toEqual([]);
  });
});
