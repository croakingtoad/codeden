import type { ItemOf } from "@codeden/contracts";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { ApprovalCard } from "@/components/thread/cards/approval-card";
import { QuestionCard } from "@/components/thread/cards/question-card";
import { createMockClient } from "@/lib/api/mock";
import { renderWithClient } from "./utils";

const approval: ItemOf<"approval_request"> = {
  id: "ap",
  kind: "approval_request",
  status: "in_progress",
  requestId: "req-1",
  action: "git_destructive",
  title: "Force push to main",
  reason: "Rewrites history",
  command: "git push --force",
  options: ["allow_once", "allow_session", "deny"],
};

describe("ApprovalCard", () => {
  it("sends the chosen decision", async () => {
    const client = createMockClient();
    const respond = vi.spyOn(client, "respond").mockResolvedValue();
    renderWithClient(<ApprovalCard item={approval} sessionId="s1" />, client);
    expect(screen.getByText("Force push to main")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Always allow this session/ }));
    await waitFor(() =>
      expect(respond).toHaveBeenCalledWith("s1", "req-1", {
        kind: "approval",
        decision: "allow_session",
      }),
    );
  });
});

describe("ApprovalCard for a plan", () => {
  const planApproval: ItemOf<"approval_request"> = {
    id: "ap-plan",
    kind: "approval_request",
    status: "in_progress",
    requestId: "req-plan",
    action: "plan",
    title: "Approve the plan and start implementing",
    options: ["allow_once", "deny"],
  };

  it("approves the plan", async () => {
    const client = createMockClient();
    const respond = vi.spyOn(client, "respond").mockResolvedValue();
    renderWithClient(<ApprovalCard item={planApproval} sessionId="s1" />, client);
    expect(screen.getByText("Plan ready")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Always allow/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /Approve plan/ }));
    await waitFor(() =>
      expect(respond).toHaveBeenCalledWith("s1", "req-plan", {
        kind: "approval",
        decision: "allow_once",
      }),
    );
  });

  it("keeps planning with feedback", async () => {
    const client = createMockClient();
    const respond = vi.spyOn(client, "respond").mockResolvedValue();
    renderWithClient(<ApprovalCard item={planApproval} sessionId="s1" />, client);
    fireEvent.click(screen.getByRole("button", { name: /Keep planning/ }));
    fireEvent.change(screen.getByLabelText("Feedback on the plan"), {
      target: { value: "Split step 2" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Keep planning/ }));
    await waitFor(() =>
      expect(respond).toHaveBeenCalledWith("s1", "req-plan", {
        kind: "approval",
        decision: "deny",
        message: "Split step 2",
      }),
    );
  });
});

describe("QuestionCard", () => {
  it("collects options and free text, then answers", async () => {
    const client = createMockClient();
    const respond = vi.spyOn(client, "respond").mockResolvedValue();
    const item: ItemOf<"user_question"> = {
      id: "q",
      kind: "user_question",
      status: "in_progress",
      requestId: "req-q",
      questions: [
        {
          id: "a",
          question: "Strategy?",
          options: [{ label: "Backoff" }, { label: "Fixed" }],
          multiSelect: false,
          allowFreeText: false,
        },
        { id: "b", question: "Then?", options: [], multiSelect: false, allowFreeText: true },
      ],
    };
    renderWithClient(<QuestionCard item={item} sessionId="s1" />, client);
    const send = screen.getByRole("button", { name: "Send answer" });
    expect((send as HTMLButtonElement).disabled).toBe(true);
    // The agent's own questions are answered, not dismissed.
    expect(screen.queryByRole("button", { name: "Dismiss" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /Backoff/ }));
    fireEvent.change(screen.getByPlaceholderText(/your own answer/), {
      target: { value: "Dead-letter it" },
    });
    fireEvent.click(send);
    await waitFor(() =>
      expect(respond).toHaveBeenCalledWith("s1", "req-q", {
        kind: "answer",
        answers: { a: ["Backoff"], b: ["Dead-letter it"] },
      }),
    );
  });

  it("lets the user dismiss an MCP server's form without filling it in", async () => {
    const client = createMockClient();
    const respond = vi.spyOn(client, "respond").mockResolvedValue();
    const item: ItemOf<"user_question"> = {
      id: "q",
      kind: "user_question",
      status: "in_progress",
      requestId: "req-form",
      mcpServer: "deploy",
      questions: [
        {
          id: "environment",
          header: "Environment",
          question: "deploy asks: Where should I deploy?",
          options: [{ label: "Staging" }, { label: "Production" }],
          multiSelect: false,
          allowFreeText: false,
        },
        {
          id: "token",
          question: "Deploy token",
          options: [],
          multiSelect: false,
          allowFreeText: true,
        },
      ],
    };
    renderWithClient(<QuestionCard item={item} sessionId="s1" />, client);
    expect(screen.getByText(/Your answers go to deploy/)).toBeTruthy();
    // Nothing is filled in, so the only way on is to dismiss it.
    const send = screen.getByRole("button", { name: "Send answer" }) as HTMLButtonElement;
    expect(send.disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    await waitFor(() => expect(respond).toHaveBeenCalledWith("s1", "req-form", { kind: "cancel" }));
    expect(respond).toHaveBeenCalledTimes(1);
  });
});
