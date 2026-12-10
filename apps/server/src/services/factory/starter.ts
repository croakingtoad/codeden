import type { Session, StartedBy } from "@codeden/contracts";
import { badRequest } from "../errors";

/** Who starts factory sessions; `id: "factory"` marks them for limits and the kill switch. */
export const FACTORY_STARTER: StartedBy = { kind: "pm", id: "factory" };

/** A session the factory loop started (builder, reviewer, scout, lens or revert). */
export function isFactorySession(s: Pick<Session, "startedBy">): boolean {
  return s.startedBy.kind === FACTORY_STARTER.kind && s.startedBy.id === FACTORY_STARTER.id;
}

/**
 * CDEN-167: the factory marker grants factory treatment (no leaf-only rule, its own limits), so
 * a `startedBy` that came from an API caller may not claim it. Only the factory loop sets it.
 */
export function refuseFactoryStarter(startedBy: StartedBy): void {
  if (isFactorySession({ startedBy })) {
    throw badRequest("startedBy pm/factory is reserved for the factory loop", "reserved_starter");
  }
}
