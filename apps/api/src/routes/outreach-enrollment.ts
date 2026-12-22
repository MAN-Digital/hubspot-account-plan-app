import type { Database } from "@hap/db";
import { companyIdParamSchema, sequenceEnrollmentRequestSchema } from "@hap/validators";
import { Hono } from "hono";
import { HubSpotClient } from "../lib/hubspot-client.js";
import type { TenantVariables } from "../middleware/tenant.js";
import { enrollApprovedPerson, type SequenceDeliveryClient } from "../services/outreach/enroll.js";

type Vars = TenantVariables & { userId?: string; userEmail?: string };
type RoutesDeps = {
  clientFor?: (tenantId: string, db: Database) => SequenceDeliveryClient;
};

export function createOutreachEnrollmentRoutes(deps: RoutesDeps = {}) {
  const clientFor =
    deps.clientFor ?? ((tenantId, db) => new HubSpotClient({ tenantId, db }).sequences());
  const routes = new Hono<{ Variables: Vars }>();

  routes.post("/:companyId/sequence-enrollments", async (c) => {
    const tenantId = c.get("tenantId");
    const hubspotUserId = c.get("userId");
    const db = c.get("db");
    if (!tenantId || !db) return c.json({ error: "tenant_context_missing" }, 500);
    if (!hubspotUserId) return c.json({ error: "user_context_missing" }, 401);

    const companyId = companyIdParamSchema.safeParse(c.req.param("companyId"));
    if (!companyId.success) return c.json({ error: "invalid_company_id" }, 400);
    const body = sequenceEnrollmentRequestSchema.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: "invalid_enrollment_request" }, 400);

    const result = await enrollApprovedPerson(db.separately, clientFor(tenantId, db), {
      tenantId,
      companyId: companyId.data,
      hubspotUserId,
      signedInEmail: c.get("userEmail"),
      ...body.data,
    });
    if (!result.ok) {
      const { status, error, detail } = result;
      return c.json(detail ? { error, detail } : { error }, status);
    }
    const { enrollmentId, sequenceId, created } = result;
    return c.json({ enrollmentId, sequenceId }, created ? 201 : 200);
  });

  return routes;
}
