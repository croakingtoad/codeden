import type { FactoryWorkItem } from "@codeden/contracts";
import { render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PipelineDiagram } from "@/components/factory/pipeline-diagram";
import { viewPipeline } from "@/components/factory-view/stages";
import { stepTrail } from "@/components/factory-view/step-trail";
import { ViewCardButton } from "@/components/factory-view/view-card";
import { createMockClient } from "@/lib/api/mock";
import { FactoryItemPage } from "@/routes/factory-item";
import { NOW, status, w } from "./scene-fixtures";
import { renderWithClient } from "./utils";

/**
 * CDEN-288: an item the lifecycle scheduler holds back (`ineligible`, FR-F2) gives that reason
 * wherever it would say it waits for an agent: the Factory view card, the factory panel's chip
 * and the item page. Without the field (eligible, GitHub projects: NFR-3) they read as before.
 */

afterEach(() => vi.restoreAllMocks());

const HELD = [
  { code: "blocked" as const, text: "waiting on CDEN-7", keys: ["CDEN-7"] },
  { code: "other_phase" as const, text: "next cycle (Cycle 4)", keys: [] },
];
const REASON = "waiting on CDEN-7; next cycle (Cycle 4)";

const queued = (patch: Partial<FactoryWorkItem> = {}) =>
  w("i1", 7, { stage: "backlog", step: "queued", type: "feature", ...patch });

const cardOf = (item: FactoryWorkItem) => {
  const card = viewPipeline(status({ backlog: [item] }), new Map(), NOW).stages.type[0];
  if (!card) throw new Error("no card");
  return card;
};

describe("the Factory view card of a held item", () => {
  it("gives the scheduler's reason once, and never says it waits for an agent", () => {
    render(
      <ViewCardButton card={cardOf(queued({ ineligible: HELD }))} now={NOW} onOpen={() => {}} />,
    );
    const button = screen.getByRole("button");
    expect(button.textContent).not.toMatch(/Waiting for/);
    expect(button.textContent?.split(REASON)).toHaveLength(2);
    expect(screen.getByTestId("factory-view-card-ineligible").textContent).toBe(REASON);
  });

  it("keeps the slot message when it isn't held (GitHub projects)", () => {
    render(<ViewCardButton card={cardOf(queued())} now={NOW} onOpen={() => {}} />);
    expect(screen.getByRole("button").textContent).toContain("Waiting for an agent");
    expect(screen.queryByTestId("factory-view-card-ineligible")).toBeNull();
  });

  it("gives the reason as the side sheet's step note, not a free agent", () => {
    const at = (held: string | null) =>
      stepTrail({ type: "feature", step: "queued", stage: "backlog", held }).find(
        (s) => s.mark === "current",
      )?.note;
    expect(at(REASON)).toBe(`Held back: ${REASON}`);
    expect(at(null)).toBe("Waiting for a free agent");
  });
});

describe("the factory panel's chip of a held item", () => {
  const chipTitle = async (item: FactoryWorkItem) => {
    renderWithClient(<PipelineDiagram f={status({ backlog: [item] })} />, undefined, {
      withRouter: true,
    });
    const chip = await screen.findByTestId("pipeline-chip");
    return chip.getAttribute("title") ?? "";
  };

  it("gives the reason instead of waiting for a free agent", async () => {
    const title = await chipTitle(queued({ ineligible: HELD }));
    expect(title).toContain(`Held back: ${REASON}`);
    expect(title).not.toContain("Waiting for a free agent");
  });

  it("keeps today's hint for an item that isn't held", async () => {
    const title = await chipTitle(queued());
    expect(title).toContain("Waiting for a free agent");
    expect(title).not.toContain("Held back");
  });
});

describe("the item page of a held item", () => {
  const renderPage = async (patch: Record<string, unknown>) => {
    const client = createMockClient();
    const { item, cost } = await client.factory.item("p-storefront", "fw-14");
    vi.spyOn(client.factory, "item").mockResolvedValue({
      item: { ...item, stage: "backlog", specApproval: null, reason: null, note: null, ...patch },
      cost,
    });
    renderWithClient(<FactoryItemPage projectId="p-storefront" itemId="fw-14" />, client, {
      withRouter: true,
    });
    return screen.findByTestId("factory-item-stage");
  };

  it("says why it is held back, in the header and above the issue", async () => {
    const stage = await renderPage({ ineligible: HELD });
    expect(stage.textContent).toContain("Held back");
    expect(stage.textContent).not.toContain("Waiting for an agent");
    expect(screen.getByTestId("factory-item-held").textContent).toContain(REASON);
  });

  it("reads as before when it isn't held (GitHub projects)", async () => {
    const stage = await renderPage({});
    expect(stage.textContent).toContain("Waiting for an agent");
    expect(screen.queryByTestId("factory-item-held")).toBeNull();
  });
});
