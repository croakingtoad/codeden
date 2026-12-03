import type { Project } from "@codeden/contracts";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { toast } from "sonner";
import { describe, expect, it, vi } from "vitest";
import { AutonomyDialog } from "@/components/factory/autonomy-dialog";
import {
  invalidLogins,
  parseLogins,
  trustedAuthorsHelp,
} from "@/components/factory/trusted-authors";
import { createMockClient } from "@/lib/api/mock";
import { projects } from "@/lib/api/mock/fixtures/world";
import { renderWithClient } from "./utils";

// CDEN-133: trusted authors may name their tracker (github:x, itsaplan:x); a bare entry is GitHub.

const storefront = projects.find((p) => p.id === "p-storefront") as Project;
const itsaplan = { kind: "itsaplan", projectKey: "OPS" } as unknown as Project["tracker"];

function renderSettings(project: Project) {
  const client = createMockClient();
  const setMode = vi.spyOn(client.factory, "setMode");
  renderWithClient(<AutonomyDialog project={project} open onOpenChange={() => {}} />, client, {
    withRouter: true,
  });
  return setMode;
}

/** Save, once the dialog knows the project's factory status (it can't save before). */
async function save() {
  const button = screen.getByRole("button", { name: "Save settings" }) as HTMLButtonElement;
  await waitFor(() => expect(button.disabled).toBe(false));
  fireEvent.click(button);
}

describe("trusted authors (CDEN-133)", () => {
  it("keeps qualified and bare logins as written, and lists the rest", () => {
    const text = "itsaplan:qwenny\ngithub:octocat, @my-teammate\n-not a!login gitlab:x octocat";
    expect(parseLogins(text)).toEqual([
      "itsaplan:qwenny",
      "github:octocat",
      "my-teammate",
      "octocat",
    ]);
    expect(invalidLogins(text)).toEqual(["-not", "a!login", "gitlab:x"]);
  });

  it("names the formats, and the project's tracker when it isn't GitHub", () => {
    expect(trustedAuthorsHelp("codeden-bot", { kind: "github" })).toMatch(
      /^One per line: github:octocat, itsaplan:qwenny, or a bare GitHub login\. .*@codeden-bot/,
    );
    expect(trustedAuthorsHelp(null, { kind: "github" })).not.toMatch(/This project's issues/);
    expect(trustedAuthorsHelp(null, itsaplan)).toMatch(
      /This project's issues are in itsaplan: name its people as itsaplan:<username>\./,
    );
  });

  it("saves itsaplan and GitHub authors of an itsaplan project, and shows what it can't save", async () => {
    const success = vi.spyOn(toast, "success").mockImplementation(() => "t");
    const setMode = renderSettings({ ...storefront, tracker: itsaplan } as Project);

    const authors = (await screen.findByLabelText("Trusted authors")) as HTMLTextAreaElement;
    expect(authors.placeholder).toBe("itsaplan:my-teammate\ngithub:octocat");
    fireEvent.change(authors, { target: { value: "itsaplan:qwenny\ngithub:octocat\n-bad!" } });
    expect(screen.getByTestId("trusted-authors-error").textContent).toMatch(
      /^Not a login, so not saved: -bad!\./,
    );
    expect(authors.getAttribute("aria-invalid")).toBe("true");

    await save();
    await waitFor(() => expect(setMode).toHaveBeenCalled());
    expect(setMode.mock.calls[0]?.[1]).toMatchObject({
      limits: { trustedAuthors: ["itsaplan:qwenny", "github:octocat"] },
    });
    success.mockRestore();
  });

  it("loads and saves a saved list unchanged", async () => {
    const success = vi.spyOn(toast, "success").mockImplementation(() => "t");
    const saved = ["octocat", "github:hubot", "itsaplan:qwenny"];
    const project = {
      ...storefront,
      factoryLimits: { ...storefront.factoryLimits, trustedAuthors: saved },
    } as Project;
    const setMode = renderSettings(project);

    const authors = (await screen.findByLabelText("Trusted authors")) as HTMLTextAreaElement;
    expect(authors.value).toBe(saved.join("\n"));
    expect(screen.queryByTestId("trusted-authors-error")).toBeNull();
    // Any edit re-reads the box; the saved entries come through as they were.
    fireEvent.change(authors, { target: { value: `${authors.value}\n` } });
    await save();
    await waitFor(() => expect(setMode).toHaveBeenCalled());
    expect(setMode.mock.calls[0]?.[1]).toMatchObject({ limits: { trustedAuthors: saved } });
    success.mockRestore();
  });
});
