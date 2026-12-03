import {
  ITSAPLAN_RUNNER_OFF,
  type ItsaplanIntegrationStatus,
  type ItsaplanRunnerStatus,
} from "@codeden/contracts";
import { screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { ItsaplanSettings } from "@/components/settings/sections-itsaplan";
import type { ItsaplanIntegrationApi } from "@/lib/api/itsaplan-api";
import { createMockClient } from "@/lib/api/mock";
import { renderWithClient } from "./utils";

const refusal = "This agent has an invocation URL; its runs are delivered there.";

function renderWith(status: Partial<ItsaplanIntegrationStatus>) {
  const full: ItsaplanIntegrationStatus = {
    baseUrl: "https://plan.example.com/api",
    keySet: true,
    keychain: "keyring",
    runner: ITSAPLAN_RUNNER_OFF,
    ...status,
  };
  const api = { status: vi.fn(async () => full) } as unknown as ItsaplanIntegrationApi;
  return renderWithClient(<ItsaplanSettings />, { ...createMockClient(), itsaplan: api });
}

const endpointUrl: ItsaplanRunnerStatus = {
  state: "endpoint_url",
  detail: refusal,
  since: new Date(Date.now() - 5 * 60_000).toISOString(),
};

describe("ItsaplanSettings: runner stopped by an endpoint URL (CDEN-57)", () => {
  it("explains that runs are not claimed and what to do", async () => {
    renderWith({ runner: endpointUrl });
    const notice = await screen.findByTestId("itsaplan-runner-endpoint-url");
    const text = notice.textContent ?? "";
    expect(text).toMatch(/not picking up this agent's runs/);
    expect(text).toMatch(/has an endpoint URL/);
    expect(text).toMatch(/not claimed or worked on here/);
    expect(text).toMatch(/remove the endpoint URL from the agent/);
    expect(text).toMatch(/uses a runner connection/);
    expect(text).toMatch(/since 5 min ago/);
    expect(text).toContain(refusal);
  });

  it.each<[string, Partial<ItsaplanIntegrationStatus>]>([
    ["polling", { runner: { state: "polling", detail: null, since: endpointUrl.since } }],
    [
      "polling after a failed claim",
      { runner: { state: "polling", detail: "timeout", since: null } },
    ],
    ["off (no itsaplan project maps the agent)", { runner: ITSAPLAN_RUNNER_OFF }],
    ["not connected (GitHub-only)", { baseUrl: null, keySet: false }],
    ["not connected, even with a stale endpoint_url state", { keySet: false, runner: endpointUrl }],
  ])("shows nothing when the runner is %s", async (_name, status) => {
    renderWith(status);
    expect(await screen.findByTestId("itsaplan-connection")).toBeTruthy();
    await screen.findByText(/Connected|Not connected/);
    expect(screen.queryByTestId("itsaplan-runner-endpoint-url")).toBeNull();
    expect(screen.queryByText(/not picking up this agent's runs/)).toBeNull();
  });
});
