import {
  ItsaplanAgentsRequest,
  type ItsaplanAgentsResponse,
  type ItsaplanProjectsResponse,
  ItsaplanTestRequest,
  type ItsaplanTestResponse,
  SaveItsaplanRequest,
} from "@codeden/contracts";
import { Hono } from "hono";
import type { AppServices } from "../services/container";
import { jsonBody } from "./validate";

const codes = { baseUrl: "itsaplan_invalid_url" };

/**
 * `/api/integrations/itsaplan` (FR-ID1): status, connection test, the team's AI agents, save and
 * disconnect, and the projects the saved key can see (the project key picker, FR-U1). Keys travel only in request bodies and are never returned.
 */
export function integrationRoutes(s: AppServices) {
  return new Hono()
    .get("/itsaplan", async (c) => c.json(await s.itsaplan.status()))
    .post("/itsaplan/test", jsonBody(ItsaplanTestRequest, codes), async (c) => {
      const body: ItsaplanTestResponse = {
        account: await s.itsaplan.test(c.req.valid("json")),
      };
      return c.json(body);
    })
    .post("/itsaplan/agents", jsonBody(ItsaplanAgentsRequest, codes), async (c) => {
      const body: ItsaplanAgentsResponse = {
        agents: await s.itsaplan.agents(c.req.valid("json")),
      };
      return c.json(body);
    })
    .get("/itsaplan/projects", async (c) => {
      const body: ItsaplanProjectsResponse = { projects: await s.itsaplan.projects() };
      return c.json(body);
    })
    .put("/itsaplan", jsonBody(SaveItsaplanRequest, codes), async (c) =>
      c.json(await s.itsaplan.save(c.req.valid("json"))),
    )
    .delete("/itsaplan", async (c) => c.json(await s.itsaplan.disconnect()));
}
