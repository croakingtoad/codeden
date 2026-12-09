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

  it("finds includes, Object.is, template literals, Kind names and bracket access (CDEN-88)", () => {
    const text = [
      'if (["github"].includes(kind)) a();',
      'if (["github", "gitlab"].includes(x.kind)) a();',
      "if (Object.is(t.kind, `github`)) a();",
      'if (Object.is("github", t.kind)) a();',
      "if (t.kind === `github`) a();",
      'if (trackerKind === "github") a();',
      'if (t["kind"] === "github") a();',
      "switch (trackerKind) {",
      "  case `github`:",
      "}",
      "switch (t['kind']) {",
      '  case "github":',
      "}",
    ].join("\n");
    expect(siteLines(text).map((s) => s.line)).toEqual([1, 2, 3, 4, 5, 6, 7, 9, 12]);
  });

  it("finds array, object-member and aliased constants (CDEN-88)", () => {
    const text = [
      'const PR_KINDS = ["github", "gitlab"] as const;',
      'const KINDS = { GITHUB: "github", LOCAL: "local" } as const;',
      "if (PR_KINDS.includes(t.kind)) a();",
      "if (t.kind === KINDS.GITHUB) a();",
      "if (t.kind === KINDS.LOCAL) a();",
    ].join("\n");
    const consts = githubConstants(text);
    expect(consts).toEqual(["PR_KINDS", "KINDS.GITHUB"]);
    expect(siteLines(text, consts).map((s) => s.line)).toEqual([3, 4]);

    const aliased = [
      'import { GITHUB_KIND as G } from "./kinds";',
      "if (t.kind === G) a();",
      "if (t.kind === H) a();",
    ].join("\n");
    expect(siteLines(aliased, ["GITHUB_KIND"]).map((s) => s.line)).toEqual([2]);
  });

  it("follows aliased object imports and namespace imports (CDEN-310)", () => {
    const aliasedObject = [
      'import { KINDS as K } from "./k";',
      "if (t.kind === K.GITHUB) a();",
      "if (t.kind === K.OTHER) a();",
    ].join("\n");
    expect(siteLines(aliasedObject, ["KINDS.GITHUB"]).map((s) => s.line)).toEqual([2]);

    const namespace = [
      'import * as k from "./k";',
      "if (t.kind === k.GITHUB_KIND) a();",
      "if (t.kind === k.OTHER) a();",
    ].join("\n");
    expect(siteLines(namespace, ["GITHUB_KIND"]).map((s) => s.line)).toEqual([2]);

    const typeNamespace = [
      'import type * as k from "./k";',
      "if (t.kind === k.KINDS.GITHUB) a();",
      "if (t.kind === k.KINDS.OTHER) a();",
    ].join("\n");
    expect(siteLines(typeNamespace, ["KINDS.GITHUB"]).map((s) => s.line)).toEqual([2]);
  });

  it("does not flag github used for anything but a kind", () => {
    const text = [
      'if (repo.includes("github")) a();',
      'if (url === "github.com") a();',
      'if (githubToken === "github") a();',
      'if (name === "github") a();',
      'if (Object.is(name, "github")) a();',
      'if (["github"].includes(name)) a();',
      'if (mankind === "github") a();',
      'if (t["kinds"] === "github") a();',
      "const host = `github.com`;",
    ].join("\n");
    expect(siteLines(text)).toEqual([]);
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
