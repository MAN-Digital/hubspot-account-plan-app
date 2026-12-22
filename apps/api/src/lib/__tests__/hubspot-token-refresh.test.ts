/**
 * Token refresh when several requests of one account arrive together, against a
 * real database with production's permissions. HubSpot may replace the refresh
 * token on every use, so a second refresh with the old one must never happen:
 * it would look as if the customer had removed the app.
 */
import { randomUUID } from "node:crypto";
import { createDatabase, type Database, tenantHubspotOauth, tenants } from "@hap/db";
import { eq, like } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createRestrictedDatabase } from "../../__tests__/helpers/rls-role";
import { encryptProviderKey } from "../encryption";
import { HubSpotClient, TenantAccessRevokedError } from "../hubspot-client";
import { withTenantTxHandle } from "../tenant-tx";

const DATABASE_URL =
  process.env.DATABASE_URL ?? "postgresql://hap:hap_local_dev@localhost:5433/hap_dev";
const admin = createDatabase(DATABASE_URL);
let appDb: Database;
let recordsDb: Database;
const PORTAL_PREFIX = `tokenrefresh-${randomUUID().slice(0, 8)}-`;

/** A HubSpot that replaces both tokens on every refresh. */
class RotatingHubSpot {
  refresh = "refresh-0";
  access = "access-0";
  refreshes = 0;
  refreshSignals: Array<AbortSignal | null | undefined> = [];
  fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    if (String(input).includes("/oauth/")) {
      this.refreshSignals.push(init?.signal);
      const sent = new URLSearchParams(String(init?.body)).get("refresh_token");
      await new Promise((done) => setTimeout(done, 50));
      if (sent !== this.refresh) {
        return new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 });
      }
      this.refreshes += 1;
      this.refresh = `refresh-${this.refreshes}`;
      this.access = `access-${this.refreshes}`;
      return new Response(
        JSON.stringify({
          access_token: this.access,
          refresh_token: this.refresh,
          expires_in: 1800,
          token_type: "bearer",
        }),
      );
    }
    const bearer = new Headers(init?.headers).get("authorization");
    return bearer === `Bearer ${this.access}`
      ? new Response(JSON.stringify({ id: "1", properties: { name: "Acme" } }))
      : new Response("{}", { status: 401 });
  }) as unknown as typeof fetch;
}

async function seed(expiresAt: Date) {
  const [tenant] = await admin
    .insert(tenants)
    .values({ hubspotPortalId: `${PORTAL_PREFIX}${randomUUID().slice(0, 8)}`, name: "Refresh" })
    .returning();
  if (!tenant) throw new Error("no tenant");
  await admin.insert(tenantHubspotOauth).values({
    tenantId: tenant.id,
    accessTokenEncrypted: encryptProviderKey(tenant.id, "access-0"),
    refreshTokenEncrypted: encryptProviderKey(tenant.id, "refresh-0"),
    expiresAt,
    scopes: ["oauth"],
  });
  return tenant.id;
}

/** One API request: its transaction stays open until the work after the call is done. */
async function request(tenantId: string, hubspot: RotatingHubSpot) {
  const db = await withTenantTxHandle(appDb, tenantId, recordsDb);
  try {
    const client = new HubSpotClient({ tenantId, db, fetch: hubspot.fetch });
    const company = await client.getCompanyProperties("1", ["name"]);
    await new Promise((done) => setTimeout(done, 150));
    return company.name;
  } finally {
    await db.release();
  }
}
const isActive = async (tenantId: string) =>
  (await admin.select().from(tenants).where(eq(tenants.id, tenantId)))[0]?.isActive;

beforeAll(async () => {
  process.env.HUBSPOT_CLIENT_ID ??= "client-id";
  appDb = await createRestrictedDatabase(DATABASE_URL);
  recordsDb = await createRestrictedDatabase(DATABASE_URL);
});
afterAll(() => admin.delete(tenants).where(like(tenants.hubspotPortalId, `${PORTAL_PREFIX}%`)));

describe("refreshing an expired token", () => {
  it("refreshes once for several requests, and keeps the account connected", async () => {
    const tenantId = await seed(new Date(Date.now() - 60_000));
    const hubspot = new RotatingHubSpot();
    const names = await Promise.all([1, 2, 3, 4].map(() => request(tenantId, hubspot)));
    expect(names).toEqual(["Acme", "Acme", "Acme", "Acme"]);
    expect(hubspot.refreshes).toBe(1);
    expect(await isActive(tenantId)).toBe(true);
  });

  it("does the same when HubSpot rejects a token that had not expired", async () => {
    const tenantId = await seed(new Date(Date.now() + 3_600_000));
    const hubspot = new RotatingHubSpot();
    hubspot.access = "replaced-by-hubspot";
    const names = await Promise.all([1, 2, 3].map(() => request(tenantId, hubspot)));
    expect(names).toEqual(["Acme", "Acme", "Acme"]);
    expect(hubspot.refreshes).toBe(1);
  });

  it("keeps the new token when the request that fetched it is rolled back", async () => {
    const tenantId = await seed(new Date(Date.now() - 60_000));
    const hubspot = new RotatingHubSpot();
    const db = await withTenantTxHandle(appDb, tenantId, recordsDb);
    await new HubSpotClient({ tenantId, db, fetch: hubspot.fetch }).getCompanyProperties("1", []);
    await db.abort(new Error("request failed")).catch(() => {});
    expect(await request(tenantId, hubspot)).toBe("Acme");
    expect(hubspot.refreshes).toBe(1);
  });

  it("takes turns in background jobs too, which have no request transaction around them", async () => {
    const tenantId = await seed(new Date(Date.now() - 60_000));
    const hubspot = new RotatingHubSpot();
    const job = async () => {
      const client = new HubSpotClient({ tenantId, db: admin, fetch: hubspot.fetch });
      return (await client.getCompanyProperties("1", ["name"])).name;
    };
    expect(await Promise.all([job(), job(), job()])).toEqual(["Acme", "Acme", "Acme"]);
    expect(hubspot.refreshes).toBe(1);
    expect(await isActive(tenantId)).toBe(true);
  });

  it("disconnects the account when HubSpot really has revoked it", async () => {
    const tenantId = await seed(new Date(Date.now() - 60_000));
    const hubspot = new RotatingHubSpot();
    hubspot.refresh = "revoked";
    await expect(request(tenantId, hubspot)).rejects.toBeInstanceOf(TenantAccessRevokedError);
    expect(await isActive(tenantId)).toBe(false);
  });

  it("gives HubSpot a full minute, because giving up loses a token HubSpot already replaced", async () => {
    const tenantId = await seed(new Date(Date.now() - 60_000));
    const hubspot = new RotatingHubSpot();
    const timeout = vi.spyOn(AbortSignal, "timeout");
    await request(tenantId, hubspot);
    expect(hubspot.refreshSignals).toHaveLength(1);
    expect(timeout.mock.results.map((r) => r.value)).toContain(hubspot.refreshSignals[0]);
    const limits = timeout.mock.calls.map(([ms]) => ms);
    timeout.mockRestore();
    expect(limits).toEqual([60_000]);
  });
});
