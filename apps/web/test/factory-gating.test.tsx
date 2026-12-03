import type { FactoryNeed, Project } from "@codeden/contracts";
import { screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { AutonomyDialog } from "@/components/factory/autonomy-dialog";
import { modesFor, trackerPlace } from "@/components/factory/meta";
import { ApiRequestError } from "@/lib/api/http";
import { createMockClient } from "@/lib/api/mock";
import { assertFactoryProject, factoryNeedOf } from "@/lib/api/mock/factory-gating";
import { projects } from "@/lib/api/mock/fixtures/world";
import { modeErrorText } from "@/lib/factory";
import { renderWithClient } from "./utils";

const storefront = projects.find((p) => p.id === "p-storefront") as Project;
const notes = projects.find((p) => p.id === "p-notes") as Project;
// The dialog reads only the tracker's kind; the rest of an itsaplan tracker doesn't matter here.
const itsaplan = { kind: "itsaplan", projectKey: "OPS" } as unknown as Project["tracker"];
const withTracker = (p: Project, tracker: Project["tracker"]) => ({ ...p, tracker }) as Project;

describe("factory gating messages (FR-A3)", () => {
  it("maps the code host and tracker refusals, and an older server's code, to plain text", () => {
    const text = (code: string) => modeErrorText(new ApiRequestError(409, code, "raw"));
    expect(text("code_host_required")).toMatch(/need a GitHub code host: connect the project/);
    expect(text("tracker_required")).toMatch(/need an issue tracker: choose one in the project's/);
    expect(text("not_a_github_project")).toBe(
      "The software and dark factory need a GitHub project.",
    );
    expect(text("something_else")).toBe("raw");
  });

  it("the mock asks for the code host first, then a tracker of any kind", () => {
    expect(factoryNeedOf(storefront)).toBeNull();
    expect(factoryNeedOf(withTracker(storefront, itsaplan))).toBeNull();
    expect(factoryNeedOf(withTracker(storefront, null))).toBe("tracker");
    expect(factoryNeedOf(notes)).toBe("code_host");
    expect(factoryNeedOf(withTracker(notes, itsaplan))).toBe("code_host");
    expect(() => assertFactoryProject(withTracker(storefront, null))).toThrow(
      expect.objectContaining({ status: 409, code: "tracker_required" }),
    );
  });

  it("the mock refuses a factory mode without a code host and reports what is missing", async () => {
    const client = createMockClient();
    expect((await client.factory.status("p-notes")).needs).toBe("code_host");
    expect((await client.factory.status("p-storefront")).needs).toBeNull();
    await expect(
      client.factory.setMode("p-notes", { mode: "software_factory" }),
    ).rejects.toMatchObject({ code: "code_host_required" });
  });
});

/** Render the dialog in the software factory with the server saying the project lacks `needs`. */
function renderDialog(project: Project, needs: FactoryNeed | null) {
  const client = createMockClient();
  const status = client.factory.status.bind(client.factory);
  vi.spyOn(client.factory, "status").mockImplementation(async (id) => ({
    ...(await status(id)),
    needs,
  }));
  renderWithClient(
    <AutonomyDialog
      project={project}
      open
      onOpenChange={() => {}}
      initialMode="software_factory"
    />,
    client,
    { withRouter: true },
  );
}

const requirement = (text: string) =>
  (screen.getByText(text).closest("li") as HTMLElement).dataset.ok;
const switchButton = () =>
  screen.getByRole("button", { name: "Switch to Software factory" }) as HTMLButtonElement;

describe("the autonomy dialog reads what the factory needs", () => {
  it("lets an itsaplan-tracked GitHub project turn the factory on", async () => {
    renderDialog(withTracker(storefront, itsaplan), null);
    await waitFor(() => expect(requirement("An issue tracker")).toBe("true"));
    expect(requirement("A GitHub project")).toBe("true");
    expect(screen.getByText("(itsaplan)")).toBeTruthy();
    expect(screen.getByText("(hearth-co/storefront)")).toBeTruthy();
    await waitFor(() => expect(switchButton().disabled).toBe(false));
  });

  it("shows a missing tracker with a link to the project's settings", async () => {
    renderDialog(withTracker(storefront, null), "tracker");
    await waitFor(() => expect(requirement("A GitHub project")).toBe("true"));
    expect(requirement("An issue tracker")).toBe("false");
    const link = screen.getByRole("link", { name: "Choose one in Settings →" });
    expect(link.getAttribute("href")).toBe("/projects/p-storefront?tab=settings");
    expect(switchButton().disabled).toBe(true);
  });

  it("shows a missing code host with the remote check, and the tracker on its own", async () => {
    renderDialog(notes, "code_host");
    await waitFor(() => expect(screen.getByRole("button", { name: /Check again/ })).toBeTruthy());
    expect(requirement("A GitHub project")).toBe("false");
    expect(requirement("An issue tracker")).toBe("false");
    expect(screen.getByRole("link", { name: "Choose one in Settings →" })).toBeTruthy();
    expect(switchButton().disabled).toBe(true);
  });

  it("keeps a GitHub project as it was", async () => {
    renderDialog(storefront, null);
    await waitFor(() => expect(requirement("A GitHub project")).toBe("true"));
    expect(requirement("An issue tracker")).toBe("true");
    expect(screen.getByText("(GitHub Issues)")).toBeTruthy();
    expect(screen.queryByRole("link", { name: "Choose one in Settings →" })).toBeNull();
  });
});

describe("the factory mode cards name the project's tracker (CDEN-128)", () => {
  const card = async (label: string) =>
    within(await screen.findByTestId("autonomy-modes"))
      .getByText(label)
      .closest("button") as HTMLElement;

  it("says issues are filed on GitHub for a GitHub-tracked project", async () => {
    renderDialog(storefront, null);
    const software = await card("Software factory");
    expect(within(software).getByText(/^Issues filed on GitHub by you/)).toBeTruthy();
    expect(within(software).getByText(/You and trusted authors, on GitHub/)).toBeTruthy();
  });

  it("names itsaplan, never GitHub, for an itsaplan-tracked project", async () => {
    renderDialog(withTracker(storefront, itsaplan), null);
    const software = await card("Software factory");
    const modes = screen.getByTestId("autonomy-modes");
    expect(within(software).getByText(/^Issues filed in itsaplan by you/)).toBeTruthy();
    expect(within(software).getByText(/You and trusted authors, in itsaplan/)).toBeTruthy();
    expect(within(modes).queryByText(/GitHub/)).toBeNull();
  });

  it("speaks of the project's issue tracker when it has none", () => {
    expect(trackerPlace(null)).toBe("in the project's issue tracker");
    expect(modesFor(null).find((m) => m.id === "software_factory")?.finds).toBe(
      "You and trusted authors, in the project's issue tracker",
    );
  });
});
