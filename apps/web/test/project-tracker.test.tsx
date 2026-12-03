import type {
  ItsaplanProjectSummary,
  Project,
  ProjectTracker,
  ProjectTrackerResponse,
  SetProjectTrackerRequest,
} from "@codeden/contracts";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { ProjectTrackerSettings } from "@/components/project/project-tracker-settings";
import { ApiRequestError } from "@/lib/api/http";
import { createMockClient } from "@/lib/api/mock";
import { projects as fixtureProjects } from "@/lib/api/mock/fixtures/world";
import type { ProjectTrackerApi } from "@/lib/api/project-tracker-api";
import {
  availabilityView,
  describeTrackerError,
  draftChanged,
  draftChangesSource,
  draftFromTracker,
  draftProblems,
  hasProblems,
  matchProject,
  projectIdentity,
  projectOptions,
  requestFromDraft,
} from "@/lib/project-tracker";
import { renderWithClient } from "./utils";

const err = (status: number, code: string, message = `server says ${code}`) =>
  new ApiRequestError(status, code, message);

const itsaplan = (over: Partial<Extract<ProjectTracker, { kind: "itsaplan" }>> = {}) =>
  ({
    kind: "itsaplan",
    baseUrl: "https://plan.example.com/api",
    projectKey: "SHOP",
    identity: { itsaplanUserId: "u1", username: "codeden", actsAs: "pm" },
    missingLabels: "create",
    ...over,
  }) as const;

const SHARED: ItsaplanProjectSummary[] = [
  { key: "WEB", ref: "storefront.WEB", name: "Website", teamName: "Storefront" },
  { key: "SHOP", ref: "storefront.SHOP", name: "Shop", teamName: "Storefront" },
  { key: "WEB", ref: "ops.WEB", name: "Ops web", teamName: "Ops" },
];

const github = fixtureProjects.find((p) => p.kind === "github") as Project;
const local = fixtureProjects.find((p) => p.kind === "local") as Project;

describe("tracker draft", () => {
  it("round-trips an itsaplan tracker into the PUT body, with defaults filled", () => {
    const draft = draftFromTracker(itsaplan({ typeOverrides: { Story: "feature" } }));
    expect(draft).toMatchObject({ kind: "itsaplan", projectKey: "SHOP", missingLabels: "create" });
    expect(requestFromDraft(draft)).toEqual({
      tracker: {
        kind: "itsaplan",
        projectKey: "SHOP",
        missingLabels: "create",
        typeOverrides: { Story: "feature" },
        workAheadOfPhase: false,
        advancePhasesAutomatically: false,
      },
      confirmReset: false,
    });
    expect(requestFromDraft(draftFromTracker(null), true)).toEqual({
      tracker: null,
      confirmReset: true,
    });
    expect(requestFromDraft(draftFromTracker({ kind: "github" })).tracker).toEqual({
      kind: "github",
    });
  });

  it("needs a project key and named, distinct type overrides for itsaplan only", () => {
    const draft = { ...draftFromTracker(null), kind: "itsaplan" as const };
    expect(draftProblems(draft).projectKey).toMatch(/Pick the itsaplan project/);
    const rows = draftProblems({
      ...draft,
      projectKey: "SHOP",
      overrides: [
        { name: "Story", type: "feature" },
        { name: " ", type: "task" },
        { name: "Story ", type: "bug" },
      ],
    });
    expect(rows.projectKey).toBeNull();
    expect(Object.keys(rows.overrides)).toEqual(["1", "2"]);
    expect(rows.overrides[2]).toMatch(/already mapped/);
    expect(hasProblems(draftProblems({ ...draft, kind: "none" }))).toBe(false);
  });

  it("is unchanged until an option differs, whatever the override order", () => {
    const saved = itsaplan({ typeOverrides: { Story: "feature", Spike: "task" } });
    const draft = draftFromTracker(saved);
    expect(draftChanged(saved, { ...draft, overrides: [...draft.overrides].reverse() })).toBe(
      false,
    );
    expect(draftChanged(saved, { ...draft, missingLabels: "skip" })).toBe(true);
    expect(draftChanged(null, draftFromTracker(null))).toBe(false);
  });

  it("knows which changes re-import the issues: a new kind or project key, not none or options", () => {
    const saved = itsaplan();
    const draft = draftFromTracker(saved);
    expect(draftChangesSource(saved, { ...draft, workAheadOfPhase: true })).toBe(false);
    expect(draftChangesSource(saved, { ...draft, projectKey: "OPS" })).toBe(true);
    expect(draftChangesSource(saved, { ...draft, kind: "github" })).toBe(true);
    expect(draftChangesSource(saved, { ...draft, kind: "none" })).toBe(false);
    expect(draftChangesSource(null, { ...draft, kind: "itsaplan" })).toBe(true);
  });

  it("lists every project by name, key and team, with the team ref when a key is shared", () => {
    expect(projectOptions(SHARED).map((o) => [o.ref, o.label, o.shared])).toEqual([
      ["ops.WEB", "Ops web · ops.WEB · Ops", true],
      ["storefront.SHOP", "Shop · SHOP · Storefront", false],
      ["storefront.WEB", "Website · storefront.WEB · Storefront", true],
    ]);
  });

  it("matches a ref, or a bare key only when one team uses it", () => {
    expect(matchProject("ops.WEB", SHARED)?.name).toBe("Ops web");
    expect(matchProject("SHOP", SHARED)?.ref).toBe("storefront.SHOP");
    expect(matchProject("WEB", SHARED)).toBeUndefined();
    expect(projectIdentity("storefront.SHOP", SHARED)).toBe("SHOP");
    expect(projectIdentity("ops.WEB", SHARED)).toBe("ops.WEB");
    expect(projectIdentity("WEB", [])).toBe("WEB");
  });

  it("always sends the ref the list knows, and counts a unique key and its ref as the same project", () => {
    const saved = itsaplan({ projectKey: "SHOP" });
    const draft = draftFromTracker(saved);
    expect(requestFromDraft(draft, false, SHARED).tracker).toMatchObject({
      projectKey: "storefront.SHOP",
    });
    const picked = { ...draft, projectKey: "storefront.SHOP" };
    expect(draftChanged(saved, picked, SHARED)).toBe(false);
    expect(draftChangesSource(saved, picked, SHARED)).toBe(false);
  });

  it("reads a shared key's saved ref, and moving to another team's project re-imports", () => {
    const saved = itsaplan({ projectKey: "WEB", projectRef: "storefront.WEB" });
    const draft = draftFromTracker(saved);
    expect(draft.projectKey).toBe("storefront.WEB");
    expect(draftChangesSource(saved, draft, SHARED)).toBe(false);
    expect(draftChangesSource(saved, { ...draft, projectKey: "ops.WEB" }, SHARED)).toBe(true);
    // Saved bare before refs, the key since became shared: picking one is a new source.
    const bare = itsaplan({ projectKey: "WEB" });
    expect(draftChangesSource(bare, { ...draft, projectKey: "ops.WEB" }, SHARED)).toBe(true);
  });
});

describe("describeTrackerError and availabilityView", () => {
  it("gives every tracker error its own title, and links the itsaplan ones to Integrations", () => {
    const cases: Array<[number, string]> = [
      [400, "tracker_needs_github"],
      [409, "itsaplan_not_connected"],
      [422, "itsaplan_project_not_found"],
      [409, "itsaplan_project_ambiguous"],
      [422, "itsaplan_unauthorized"],
      [502, "itsaplan_unreachable"],
      [503, "itsaplan_rate_limited"],
      [400, "bad_request"],
    ];
    const views = cases.map(([s, c]) => describeTrackerError(err(s, c)));
    expect(new Set(views.map((v) => v.title)).size).toBe(cases.length);
    expect(views.map((v) => v.title)).not.toContain("Something went wrong");
    expect(views[1]?.link).toBe("integrations");
    expect(views[2]?.detail).toBe("server says itsaplan_project_not_found");
    expect(views[0]?.link).toBeNull();
  });

  it("shows an unavailable tracker with its reason, so the project doesn't look empty", () => {
    expect(availabilityView({ state: "ready" }).label).toBe("Ready");
    expect(availabilityView({ state: "none" }).notice).toBeNull();
    const reasons = ["adapter_missing", "itsaplan_not_connected", "itsaplan_url_mismatch"] as const;
    const views = reasons.map((reason) =>
      availabilityView({ state: "unavailable", reason, message: `msg ${reason}` }),
    );
    expect(new Set(views.map((v) => v.notice?.title)).size).toBe(3);
    expect(views[2]?.notice?.detail).toMatch(/^msg itsaplan_url_mismatch\. .*shows none/);
    expect(views[0]?.notice?.link).toBeNull();
    expect(views[1]?.notice?.link).toBe("integrations");
  });
});

const sourceOf = (t: ProjectTracker) =>
  t ? `${t.kind} ${t.kind === "itsaplan" ? (t.projectRef ?? t.projectKey) : ""}` : null;

const LIST: ItsaplanProjectSummary[] = [
  { key: "SHOP", ref: "storefront.SHOP", name: "Storefront", teamName: "Storefront" },
  { key: "OPS", ref: "ops.OPS", name: "Operations", teamName: "Ops" },
  { key: "WEB", ref: "storefront.WEB", name: "Website", teamName: "Storefront" },
  { key: "WEB", ref: "ops.WEB", name: "Ops web", teamName: "Ops" },
];

function stored(keyOrRef: string): { projectKey: string; projectRef?: string } {
  const p = LIST.find((x) => x.ref === keyOrRef || x.key === keyOrRef);
  if (!p) return { projectKey: keyOrRef };
  const shared = LIST.filter((x) => x.key === p.key).length > 1;
  return shared ? { projectKey: p.key, projectRef: p.ref } : { projectKey: p.key };
}

function fakeTrackers(start: ProjectTrackerResponse, over: Partial<ProjectTrackerApi> = {}) {
  let state = start;
  const api: ProjectTrackerApi = {
    get: vi.fn(async () => state),
    set: vi.fn(async (_id: string, req: SetProjectTrackerRequest) => {
      const choice = req.tracker;
      const tracker: ProjectTracker =
        choice?.kind === "itsaplan"
          ? itsaplan({
              ...choice,
              missingLabels: choice.missingLabels ?? "create",
              // As the server: the bare key, plus the ref when several teams use the key.
              ...stored(choice.projectKey),
            })
          : choice;
      // As the server: a new source re-imports; no tracker keeps what was synced.
      const reset = tracker !== null && sourceOf(tracker) !== sourceOf(state.tracker);
      if (reset && !req.confirmReset) {
        throw err(409, "tracker_reset_required", "confirm to continue");
      }
      state = { tracker, availability: tracker ? { state: "ready" } : { state: "none" } };
      return { ...state, project: github, reset };
    }),
    itsaplanProjects: vi.fn(async () => LIST),
    ...over,
  };
  return api;
}

function renderScreen(project: Project, api: ProjectTrackerApi) {
  const client = { ...createMockClient(), projectTrackers: api };
  return renderWithClient(<ProjectTrackerSettings project={project} />, client, {
    withRouter: true,
  });
}

const kindButton = (name: string) => screen.getByRole("button", { name }) as HTMLButtonElement;

describe("ProjectTrackerSettings", () => {
  it("offers GitHub Issues only to a GitHub project", async () => {
    renderScreen(local, fakeTrackers({ tracker: null, availability: { state: "none" } }));
    expect(await screen.findByText("No tracker")).toBeTruthy();
    expect(kindButton("GitHub Issues").disabled).toBe(true);
    expect(screen.getByText(/this project is local-only/)).toBeTruthy();
    expect(kindButton("itsaplan").disabled).toBe(false);
  });

  it("asks before a change of source re-imports, then resends it confirmed", async () => {
    const api = fakeTrackers({ tracker: { kind: "github" }, availability: { state: "ready" } });
    renderScreen(github, api);
    expect(await screen.findByText("Ready")).toBeTruthy();
    fireEvent.click(kindButton("itsaplan"));
    const picker = await screen.findByLabelText("itsaplan project");
    await waitFor(() => expect(within(picker).getAllByRole("option")).toHaveLength(5));
    const save = screen.getByRole("button", { name: "Save" }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    fireEvent.change(picker, { target: { value: "ops.OPS" } });
    expect(screen.getByText(/Saving re-imports/)).toBeTruthy();
    fireEvent.click(save);

    const dialog = await screen.findByTestId("tracker-reset-dialog");
    expect(dialog.textContent).toMatch(/come from itsaplan OPS instead of GitHub Issues/);
    expect(dialog.textContent).toMatch(/removes the issues and pull requests it already synced/);
    expect(api.set).toHaveBeenLastCalledWith(
      github.id,
      expect.objectContaining({ confirmReset: false }),
    );
    // The 409 is the warning, not an error.
    expect(screen.queryByRole("alert")).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove and re-import" }));
    await waitFor(() =>
      expect(api.set).toHaveBeenLastCalledWith(github.id, {
        tracker: expect.objectContaining({ kind: "itsaplan", projectKey: "ops.OPS" }),
        confirmReset: true,
      }),
    );
    await waitFor(() => expect(screen.queryByTestId("tracker-reset-dialog")).toBeNull());
    expect(screen.queryByTestId("tracker-save-bar")).toBeNull();
  });

  it("cancelling the warning saves nothing", async () => {
    const api = fakeTrackers({ tracker: { kind: "github" }, availability: { state: "ready" } });
    renderScreen(github, api);
    await screen.findByText("Ready");
    fireEvent.click(kindButton("None"));
    // Moving to no tracker keeps what was synced: no warning, saved at once.
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(screen.queryByTestId("tracker-save-bar")).toBeNull());
    expect(api.set).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId("tracker-reset-dialog")).toBeNull();

    fireEvent.click(kindButton("GitHub Issues"));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    const dialog = await screen.findByTestId("tracker-reset-dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByTestId("tracker-reset-dialog")).toBeNull());
    expect(api.set).toHaveBeenCalledTimes(2);
  });

  it("saves option-only changes directly", async () => {
    const api = fakeTrackers({ tracker: itsaplan(), availability: { state: "ready" } });
    renderScreen(github, api);
    await screen.findByText("Ready");
    const picker = screen.getByLabelText("itsaplan project") as HTMLSelectElement;
    await waitFor(() => expect(picker.value).toBe("storefront.SHOP"));
    fireEvent.click(kindButton("Skip"));
    fireEvent.click(screen.getByRole("switch", { name: "Work ahead of phase" }));
    fireEvent.click(screen.getByRole("button", { name: /Add mapping/ }));
    fireEvent.change(screen.getByLabelText("itsaplan type name 1"), {
      target: { value: "Story" },
    });
    fireEvent.change(screen.getByLabelText("CodeDen type for row 1"), {
      target: { value: "feature" },
    });
    expect(screen.queryByText(/Saving re-imports/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(api.set).toHaveBeenCalledWith(github.id, {
        tracker: {
          kind: "itsaplan",
          // The ref, which the server keeps as the bare key SHOP (one team uses it).
          projectKey: "storefront.SHOP",
          missingLabels: "skip",
          typeOverrides: { Story: "feature" },
          workAheadOfPhase: true,
          advancePhasesAutomatically: false,
        },
        confirmReset: false,
      }),
    );
    expect(api.set).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId("tracker-reset-dialog")).toBeNull();
  });

  it("asks again before moving to another team's project with the same key", async () => {
    const api = fakeTrackers({
      tracker: itsaplan({ projectKey: "WEB", projectRef: "storefront.WEB" }),
      availability: { state: "ready" },
    });
    renderScreen(github, api);
    await screen.findByText("Ready");
    const picker = screen.getByLabelText("itsaplan project") as HTMLSelectElement;
    await waitFor(() => expect(picker.value).toBe("storefront.WEB"));
    expect(picker.selectedOptions[0]?.textContent).toBe("Website · storefront.WEB · Storefront");
    fireEvent.change(picker, { target: { value: "ops.WEB" } });
    expect(screen.getByText(/Saving re-imports/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    const dialog = await screen.findByTestId("tracker-reset-dialog");
    expect(dialog.textContent).toMatch(/from itsaplan ops.WEB instead of itsaplan storefront.WEB/);
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove and re-import" }));
    await waitFor(() =>
      expect(api.set).toHaveBeenLastCalledWith(github.id, {
        tracker: expect.objectContaining({ projectKey: "ops.WEB" }),
        confirmReset: true,
      }),
    );
  });

  it("asks to pick a team when a tracker saved by a bare key now has several matches", async () => {
    renderScreen(
      github,
      fakeTrackers({ tracker: itsaplan({ projectKey: "WEB" }), availability: { state: "ready" } }),
    );
    await screen.findByText("Ready");
    const picker = screen.getByLabelText("itsaplan project") as HTMLSelectElement;
    expect(await screen.findByText(/Several of your teams have a project WEB/)).toBeTruthy();
    expect(picker.value).toBe("WEB");
  });

  it("shows an unavailable tracker with its reason and where to fix it", async () => {
    renderScreen(
      github,
      fakeTrackers({
        tracker: itsaplan(),
        availability: {
          state: "unavailable",
          reason: "itsaplan_url_mismatch",
          message: "This project's itsaplan URL is not the connected one",
        },
      }),
    );
    const alert = await screen.findByRole("alert");
    expect(alert.getAttribute("data-error-code")).toBe("itsaplan_url_mismatch");
    expect(alert.textContent).toMatch(/URL doesn't match.*not the connected one/);
    expect(within(alert).getByRole("link", { name: "Open Integrations" })).toBeTruthy();
    expect(screen.getByTestId("tracker-availability").textContent).toBe("Unavailable");
  });

  it("says when itsaplan isn't connected instead of an empty project list", async () => {
    renderScreen(
      local,
      fakeTrackers(
        { tracker: null, availability: { state: "none" } },
        {
          itsaplanProjects: vi.fn(async () => {
            throw err(409, "itsaplan_not_connected", "not connected");
          }),
        },
      ),
    );
    await screen.findByText("No tracker");
    fireEvent.click(kindButton("itsaplan"));
    const alert = await screen.findByRole("alert");
    expect(alert.getAttribute("data-error-code")).toBe("itsaplan_not_connected");
    expect(within(alert).getByRole("link")).toBeTruthy();
  });

  it("shows a save error by its kind", async () => {
    const api = fakeTrackers(
      { tracker: itsaplan(), availability: { state: "ready" } },
      {
        set: vi.fn(async () => {
          throw err(422, "itsaplan_project_not_found", "can't see a project SHOP");
        }),
      },
    );
    renderScreen(github, api);
    await screen.findByText("Ready");
    fireEvent.click(kindButton("Skip"));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    const alert = await screen.findByRole("alert");
    expect(alert.getAttribute("data-error-code")).toBe("itsaplan_project_not_found");
    expect(alert.textContent).toMatch(/itsaplan project not found.*can't see a project SHOP/);
  });

  it("shows a key several teams share as its own error, with the refs to pick from", async () => {
    const api = fakeTrackers(
      { tracker: itsaplan(), availability: { state: "ready" } },
      {
        set: vi.fn(async () => {
          throw err(
            409,
            "itsaplan_project_ambiguous",
            "Several itsaplan teams have a project WEB: pick one of storefront.WEB, ops.WEB",
          );
        }),
      },
    );
    renderScreen(github, api);
    await screen.findByText("Ready");
    fireEvent.click(kindButton("Skip"));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    const alert = await screen.findByRole("alert");
    expect(alert.getAttribute("data-error-code")).toBe("itsaplan_project_ambiguous");
    expect(alert.textContent).toMatch(/Several teams use this key.*storefront.WEB, ops.WEB/);
    // It is an error to fix, not the re-import warning.
    expect(screen.queryByTestId("tracker-reset-dialog")).toBeNull();
  });
});
