import { zValidator } from "@hono/zod-validator";
import type { Context } from "hono";
import { z } from "zod";
import { ServiceError } from "../services/errors";

/**
 * Validation failures become `400 { error: { code, message } }`: `bad_request`, or the code
 * `fieldCodes` gives the first invalid field (e.g. `baseUrl` → `itsaplan_invalid_url`).
 */
function invalid(fieldCodes: Record<string, string> = {}) {
  return (result: { success: boolean; error?: unknown }, c: Context) => {
    if (result.success) return;
    if (!(result.error instanceof z.ZodError)) {
      return c.json({ error: { code: "bad_request", message: "Invalid request" } }, 400);
    }
    const field = result.error.issues[0]?.path[0];
    const code = (typeof field === "string" && fieldCodes[field]) || "bad_request";
    return c.json({ error: { code, message: z.prettifyError(result.error) } }, 400);
  };
}
const onInvalid = invalid();

/** Validate the JSON body with a contracts schema (typed for the Hono RPC client). */
export const jsonBody = <T extends z.ZodType>(schema: T, fieldCodes?: Record<string, string>) =>
  zValidator("json", schema, fieldCodes ? invalid(fieldCodes) : onInvalid);

/** Validate the query string with a contracts schema. */
export const queryOf = <T extends z.ZodType>(schema: T) => zValidator("query", schema, onInvalid);

/** Map thrown errors to JSON responses; `ServiceError` keeps its status and code. */
export function errorResponse(error: unknown, c: Context, log?: (m: string) => void) {
  if (error instanceof ServiceError) {
    return c.json({ error: { code: error.code, message: error.message } }, error.status);
  }
  log?.(`api error: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
  return c.json({ error: { code: "internal", message: "Internal server error" } }, 500);
}
