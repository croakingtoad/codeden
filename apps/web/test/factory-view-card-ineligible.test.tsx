import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { viewPipeline } from "@/components/factory-view/stages";
import { ViewCardButton } from "@/components/factory-view/view-card";
import { NOW, status, w } from "./scene-fixtures";

/** A queued card on the Factory view, as the board places it. */
const queuedCard = (patch: Parameters<typeof w>[2]) => {
  const item = w("i1", 7, { stage: "backlog", step: "queued", ...patch });
  const card = viewPipeline(status({ backlog: [item] }), new Map(), NOW).stages.type[0];
  if (!card) throw new Error("no card");
  return card;
};

describe("the Factory view card's ineligible reason (CDEN-49)", () => {
  it("says why the scheduler holds a queued item back, on the card and to screen readers", () => {
    const card = queuedCard({
      ineligible: [
        { code: "blocked", text: "waiting on CDEN-7", keys: ["CDEN-7"] },
        { code: "other_phase", text: "next cycle (Cycle 4)", keys: [] },
      ],
    });
    render(<ViewCardButton card={card} now={NOW} onOpen={() => {}} />);
    const line = screen.getByTestId("factory-view-card-ineligible");
    expect(line.textContent).toBe("waiting on CDEN-7; next cycle (Cycle 4)");
    expect(line.getAttribute("title")).toBe("Held back: waiting on CDEN-7; next cycle (Cycle 4)");
    expect(screen.getByRole("button").getAttribute("aria-label")).toContain(
      ", held back: waiting on CDEN-7; next cycle (Cycle 4)",
    );
  });

  it("renders the card as before when the field is absent or empty (GitHub projects)", () => {
    const { unmount } = render(
      <ViewCardButton card={queuedCard({})} now={NOW} onOpen={() => {}} />,
    );
    expect(screen.queryByTestId("factory-view-card-ineligible")).toBeNull();
    expect(screen.getByRole("button").getAttribute("aria-label")).not.toMatch(/held back/);
    unmount();
    render(<ViewCardButton card={queuedCard({ ineligible: [] })} now={NOW} onOpen={() => {}} />);
    expect(screen.queryByTestId("factory-view-card-ineligible")).toBeNull();
  });
});
