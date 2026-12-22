/**
 * Server-side HubSpot CRM client — Slice 3 per-tenant OAuth.
 *
 * Each install yields per-tenant access_token + refresh_token, stored
 * encrypted in the `tenant_hubspot_oauth` table via AES-256-GCM.
 *
 * Constructor takes `{ tenantId, db, fetch? }`:
 *   - `tenantId` — the tenant UUID from auth middleware.
 *   - `db` — a Drizzle handle (from `@hap/db createDatabase()`).
 *   - `fetch?` — optional injectable fetch for tests.
 *
 * Token lifecycle:
 *   - On first API call, queries `tenant_hubspot_oauth` for the tenant.
 *   - Decrypts the access token using `decryptProviderKey(tenantId, ciphertext)`.
 *   - Caches the decrypted token + `expires_at` to avoid re-decrypting.
 *   - If `expires_at - 60_000 < Date.now()`, proactively refreshes before use.
 *   - On any 401, refreshes and retries once (no infinite loop).
 *
 * See `docs/security/SECURITY.md` section 16 for the full migration plan.
 */

import { loadEnv } from "@hap/config";
import type { Database } from "@hap/db";
import { sql as drizzleSql, tenantHubspotOauth } from "@hap/db";
import { eq } from "drizzle-orm";
import { decryptProviderKey, encryptProviderKey } from "./encryption.js";
import { HubSpotSequenceApi } from "./hubspot-sequences.js";
import { OAuthHttpError, refreshAccessToken } from "./oauth.js";
import { deactivateTenant } from "./tenant-lifecycle.js";
import { type TenantScopedDatabase, withTenantTx } from "./tenant-tx.js";

const HUBSPOT_API_ROOT = "https://api.hubapi.com";

/** Pre-expiry refresh window: refresh when token expires within 60 seconds. */
const PRE_EXPIRY_WINDOW_MS = 60_000;
/**
 * Long on purpose. HubSpot may already have replaced the refresh token, and the
 * new one is lost if we stop listening; the customer would have to reconnect.
 */
const REFRESH_TIMEOUT_MS = 60_000;

/**
 * Minimal record shape returned by the CRM v3 object endpoints for the
 * paths this client uses.
 */
interface HubSpotObjectResponse {
  id: string;
  properties: Record<string, string>;
}

export type HubSpotEngagementType = "note" | "task" | "call" | "email" | "meeting";

export interface HubSpotEngagement {
  id: string;
  type: HubSpotEngagementType;
  timestamp: Date;
  content: string;
}

/**
 * A contact associated with a company, shaped for the people-selector's
 * {@link ../services/people-selector.RawContact}. `lastActivityAt` is derived
 * from `notes_last_updated` when present (best-effort recency signal); the
 * caller treats `undefined` as "no known recent activity", never fabricated.
 */
export interface HubSpotAssociatedContact {
  id: string;
  name: string;
  title?: string;
  lastActivityAt?: Date;
}

type AssociationReadResponse = {
  results?: Array<{
    from?: { id?: string };
    to?: Array<{ toObjectId?: string | number }>;
  }>;
};

type BatchReadResponse = {
  results?: Array<HubSpotObjectResponse>;
};

/**
 * HubSpot CRM v3 requires ALL property values to be strings on the wire.
 */
function coercePropertiesToStrings(
  properties: Record<string, string | boolean | number>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(properties)) {
    out[key] = typeof value === "string" ? value : String(value);
  }
  return out;
}

function combineText(parts: Array<string | undefined>): string {
  return parts
    .map((part) => part?.trim())
    .filter((part): part is string => Boolean(part && part.length > 0))
    .join("\n\n");
}

function parseTimestamp(raw: string | undefined): Date {
  if (!raw) return new Date(0);
  if (/^\d+$/.test(raw)) {
    const millis = Number(raw);
    if (Number.isFinite(millis)) {
      return new Date(millis);
    }
  }
  const parsed = new Date(raw);
  return Number.isNaN(parsed.getTime()) ? new Date(0) : parsed;
}

const ENGAGEMENT_OBJECTS: Array<{
  objectType: "notes" | "tasks" | "calls" | "emails" | "meetings";
  type: HubSpotEngagementType;
  properties: string[];
  renderContent: (properties: Record<string, string>) => string;
}> = [
  {
    objectType: "notes",
    type: "note",
    properties: ["hs_note_body", "hs_timestamp"],
    renderContent: (properties) => combineText([properties.hs_note_body]),
  },
  {
    objectType: "tasks",
    type: "task",
    properties: ["hs_task_subject", "hs_task_body", "hs_timestamp"],
    renderContent: (properties) =>
      combineText([properties.hs_task_subject, properties.hs_task_body]),
  },
  {
    objectType: "calls",
    type: "call",
    properties: ["hs_call_title", "hs_call_body", "hs_timestamp"],
    renderContent: (properties) => combineText([properties.hs_call_title, properties.hs_call_body]),
  },
  {
    objectType: "emails",
    type: "email",
    properties: ["hs_email_subject", "hs_email_text", "hs_timestamp"],
    renderContent: (properties) =>
      combineText([properties.hs_email_subject, properties.hs_email_text]),
  },
  {
    objectType: "meetings",
    type: "meeting",
    properties: ["hs_meeting_title", "hs_meeting_body", "hs_timestamp"],
    renderContent: (properties) =>
      combineText([properties.hs_meeting_title, properties.hs_meeting_body]),
  },
];

/** Cached decrypted token + expiry to avoid decrypting on every call. */
interface TokenCache {
  accessToken: string;
  expiresAt: Date;
}

export class TenantAccessRevokedError extends Error {
  constructor(message = "hubspot access revoked or app uninstalled for tenant") {
    super(message);
    this.name = "TenantAccessRevokedError";
  }
}

function isUnrecoverableRefreshFailure(error: unknown): error is OAuthHttpError {
  if (!(error instanceof OAuthHttpError) || error.status !== 400) {
    return false;
  }

  const body = error.body as {
    error?: unknown;
    error_description?: unknown;
  } | null;
  const code = typeof body?.error === "string" ? body.error.toLowerCase() : "";
  const description =
    typeof body?.error_description === "string" ? body.error_description.toLowerCase() : "";

  return code === "invalid_grant" || description.includes("revoked");
}

/** Constructor options for per-tenant OAuth client. */
export interface HubSpotClientOptions {
  tenantId: string;
  db: Database & Partial<Pick<TenantScopedDatabase, "separately">>;
  fetch?: typeof globalThis.fetch;
}

/**
 * Per-tenant HubSpot CRM client. Resolves OAuth tokens from the database,
 * decrypts them, caches locally, and auto-refreshes on expiry or 401.
 */
export class HubSpotClient {
  private readonly tenantId: string;
  private readonly db: Database;
  private readonly fetchImpl: typeof globalThis.fetch;
  private tokenCache: TokenCache | null = null;
  private refreshInFlight: Promise<string> | null = null;
  private readonly tokenTx: TenantScopedDatabase["separately"];

  constructor(options: HubSpotClientOptions) {
    this.tenantId = options.tenantId;
    this.db = options.db;
    this.fetchImpl = options.fetch ?? globalThis.fetch;
    // Scripts and background jobs have no request around them. They still need a
    // transaction: the refresh lock lasts only as long as one.
    this.tokenTx =
      options.db.separately?.bind(options.db) ??
      ((work) => withTenantTx(options.db, options.tenantId, work));
  }

  /**
   * Resolve the current access token. Queries DB on first call, then uses
   * cache. Proactively refreshes if within the pre-expiry window.
   */
  private async getAccessToken(): Promise<string> {
    // Return cached token if still valid (outside pre-expiry window)
    if (
      this.tokenCache &&
      this.tokenCache.expiresAt.getTime() - PRE_EXPIRY_WINDOW_MS > Date.now()
    ) {
      return this.tokenCache.accessToken;
    }

    // Query DB for the tenant's OAuth row
    const row = await this.db.query.tenantHubspotOauth.findFirst({
      where: eq(tenantHubspotOauth.tenantId, this.tenantId),
    });

    if (!row) {
      throw new TenantAccessRevokedError();
    }

    // Check if token is within the pre-expiry window (or already expired)
    if (row.expiresAt.getTime() - PRE_EXPIRY_WINDOW_MS < Date.now()) {
      return this.refresh(null);
    }

    // Decrypt and cache
    const accessToken = decryptProviderKey(this.tenantId, row.accessTokenEncrypted);
    this.tokenCache = {
      accessToken,
      expiresAt: row.expiresAt,
    };
    return accessToken;
  }

  /**
   * Gets a new access token. `rejected` is the token HubSpot just refused, if any.
   *
   * HubSpot may replace the refresh token on every use, so two requests must not
   * refresh with the same one: the second would look like a removed app. They
   * take turns, and whoever comes second uses the token the first one saved.
   */
  private async refresh(rejected: string | null): Promise<string> {
    this.refreshInFlight ??= this.tokenTx((db) => this.refreshUnderLock(db, rejected))
      .then((token) => {
        if (!token) throw new TenantAccessRevokedError();
        this.tokenCache = token;
        return token.accessToken;
      })
      .finally(() => {
        this.refreshInFlight = null;
      });
    return this.refreshInFlight;
  }

  /** Returns null when the customer has removed the app. */
  private async refreshUnderLock(
    db: Database,
    rejected: string | null,
  ): Promise<TokenCache | null> {
    const readRow = () =>
      db.query.tenantHubspotOauth.findFirst({
        where: eq(tenantHubspotOauth.tenantId, this.tenantId),
      });
    await db.execute(
      drizzleSql`select pg_advisory_xact_lock(hashtextextended(${`hubspot-token:${this.tenantId}`}, 0))`,
    );
    const row = await readRow();
    if (!row) return null;

    const saved = decryptProviderKey(this.tenantId, row.accessTokenEncrypted);
    const isFresh = row.expiresAt.getTime() - PRE_EXPIRY_WINDOW_MS > Date.now();
    if (isFresh && saved !== rejected) return { accessToken: saved, expiresAt: row.expiresAt };

    const env = loadEnv();
    const refreshToken = decryptProviderKey(this.tenantId, row.refreshTokenEncrypted);
    let result: Awaited<ReturnType<typeof refreshAccessToken>>;
    try {
      result = await refreshAccessToken({
        clientId: env.HUBSPOT_CLIENT_ID,
        clientSecret: env.HUBSPOT_CLIENT_SECRET,
        refreshToken,
        fetch: (url, init) =>
          this.fetchImpl(url, { ...init, signal: AbortSignal.timeout(REFRESH_TIMEOUT_MS) }),
      });
    } catch (error) {
      if (!isUnrecoverableRefreshFailure(error)) throw error;
      const current = await readRow();
      if (!current) return null;
      if (decryptProviderKey(this.tenantId, current.refreshTokenEncrypted) !== refreshToken) {
        throw error;
      }
      try {
        await deactivateTenant({ db, tenantId: this.tenantId, reason: "oauth_refresh_failed" });
      } catch (deactivateError) {
        console.error("hubspot_client.oauth_refresh_deactivate_failed", {
          tenantId: this.tenantId,
          errorClass:
            deactivateError instanceof Error
              ? deactivateError.constructor.name
              : typeof deactivateError,
        });
      }
      return null;
    }

    const expiresAt = new Date(Date.now() + result.expiresIn * 1000);
    await db
      .update(tenantHubspotOauth)
      .set({
        accessTokenEncrypted: encryptProviderKey(this.tenantId, result.accessToken),
        refreshTokenEncrypted: encryptProviderKey(this.tenantId, result.refreshToken),
        expiresAt,
        updatedAt: new Date(),
      })
      .where(eq(tenantHubspotOauth.tenantId, this.tenantId));
    return { accessToken: result.accessToken, expiresAt };
  }

  /**
   * Execute a fetch request with the tenant's Bearer token. On 401, refresh
   * and retry once. On second 401, throw (no infinite loop).
   */
  private async authenticatedFetch(
    url: string,
    init: RequestInit,
    isRetry = false,
  ): Promise<Response> {
    const token = await this.getAccessToken();
    const headers = new Headers(init.headers);
    headers.set("Authorization", `Bearer ${token}`);

    const res = await this.fetchImpl(url, { ...init, headers });

    if (res.status === 401 && !isRetry) {
      this.tokenCache = null;
      await this.refresh(token);
      return this.authenticatedFetch(url, init, true);
    }

    return res;
  }

  // ---------------------------------------------------------------------------
  // Public API — signatures unchanged from Slice 2
  // ---------------------------------------------------------------------------

  /** Sequence enrollment and its contact fields, with this tenant's token. */
  sequences(): HubSpotSequenceApi {
    return new HubSpotSequenceApi((url, init) => this.authenticatedFetch(url, init));
  }

  async getCompanyProperties(
    companyId: string,
    properties: readonly string[],
  ): Promise<Record<string, string>> {
    const params = new URLSearchParams();
    for (const p of properties) params.append("properties", p);

    const url = `${HUBSPOT_API_ROOT}/crm/v3/objects/companies/${encodeURIComponent(companyId)}?${params.toString()}`;

    const res = await this.authenticatedFetch(url, {
      method: "GET",
      headers: { Accept: "application/json" },
    });

    if (!res.ok) {
      throw new Error(`hubspot: ${res.status} ${res.statusText}`);
    }

    const json = (await res.json()) as {
      properties?: Record<string, string>;
    };
    return json.properties ?? {};
  }

  /** HubSpot refuses a batch read of more than 100 ids. */
  private async readInBatches(
    objectType: string,
    ids: string[],
    properties: string[],
  ): Promise<HubSpotObjectResponse[]> {
    const rows: HubSpotObjectResponse[] = [];
    for (let start = 0; start < ids.length; start += 100) {
      const res = await this.authenticatedFetch(
        `${HUBSPOT_API_ROOT}/crm/v3/objects/${objectType}/batch/read`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json", Accept: "application/json" },
          body: JSON.stringify({
            inputs: ids.slice(start, start + 100).map((id) => ({ id })),
            properties,
          }),
        },
      );
      if (!res.ok) throw new Error(`hubspot: ${res.status} ${res.statusText}`);
      rows.push(...(((await res.json()) as BatchReadResponse).results ?? []));
    }
    return rows;
  }

  async getCompanyEngagements(companyId: string): Promise<HubSpotEngagement[]> {
    const engagements: HubSpotEngagement[] = [];

    for (const config of ENGAGEMENT_OBJECTS) {
      const associationUrl = `${HUBSPOT_API_ROOT}/crm/v4/associations/companies/${config.objectType}/batch/read`;
      const associationRes = await this.authenticatedFetch(associationUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({
          inputs: [{ id: companyId }],
        }),
      });

      if (!associationRes.ok) {
        throw new Error(`hubspot: ${associationRes.status} ${associationRes.statusText}`);
      }

      const associationJson = (await associationRes.json()) as AssociationReadResponse;
      const engagementIds = (associationJson.results ?? [])
        .flatMap((result) => result.to ?? [])
        .map((item) => (item.toObjectId === undefined ? "" : String(item.toObjectId)))
        .filter((id) => id.length > 0);

      if (engagementIds.length === 0) {
        continue;
      }

      const rows = await this.readInBatches(config.objectType, engagementIds, config.properties);
      for (const row of rows) {
        const properties = row.properties ?? {};
        const content = config.renderContent(properties);
        if (!content) {
          continue;
        }

        engagements.push({
          id: row.id,
          type: config.type,
          timestamp: parseTimestamp(properties.hs_timestamp),
          content,
        });
      }
    }

    return engagements;
  }

  /**
   * Read contacts associated with a company via the v4 associations batch-read
   * endpoint, then hydrate names/title/recency via the v3 contacts batch-read
   * endpoint. Returns `[]` when the company has no associated contacts (no
   * second call is made in that case). Never fabricates contacts — an empty
   * result means the caller should render the empty-people state, not invent
   * filler.
   */
  async getAssociatedContacts(companyId: string): Promise<HubSpotAssociatedContact[]> {
    const associationUrl = `${HUBSPOT_API_ROOT}/crm/v4/associations/companies/contacts/batch/read`;
    const associationRes = await this.authenticatedFetch(associationUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({
        inputs: [{ id: companyId }],
      }),
    });

    if (!associationRes.ok) {
      throw new Error(`hubspot: ${associationRes.status} ${associationRes.statusText}`);
    }

    const associationJson = (await associationRes.json()) as AssociationReadResponse;
    const contactIds = (associationJson.results ?? [])
      .flatMap((result) => result.to ?? [])
      .map((item) => (item.toObjectId === undefined ? "" : String(item.toObjectId)))
      .filter((id) => id.length > 0);

    if (contactIds.length === 0) {
      return [];
    }

    const rows = await this.readInBatches("contacts", contactIds, [
      "firstname",
      "lastname",
      "jobtitle",
      "notes_last_updated",
    ]);
    return rows.map((row) => {
      const properties = row.properties ?? {};
      const name =
        combineText([properties.firstname, properties.lastname]).replace(/\n\n/g, " ") || row.id;
      const lastActivityRaw = properties.notes_last_updated;
      return {
        id: row.id,
        name,
        title: properties.jobtitle || undefined,
        lastActivityAt: lastActivityRaw ? parseTimestamp(lastActivityRaw) : undefined,
      };
    });
  }

  async createCompany(
    properties: Record<string, string | boolean | number>,
  ): Promise<HubSpotObjectResponse> {
    const url = `${HUBSPOT_API_ROOT}/crm/v3/objects/companies`;
    const res = await this.authenticatedFetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({
        properties: coercePropertiesToStrings(properties),
      }),
    });

    if (!res.ok) {
      throw new Error(`hubspot: ${res.status} ${res.statusText}`);
    }

    const json = (await res.json()) as HubSpotObjectResponse;
    return { id: json.id, properties: json.properties ?? {} };
  }

  async findContactByEmail(email: string): Promise<HubSpotObjectResponse | null> {
    const url = `${HUBSPOT_API_ROOT}/crm/v3/objects/contacts/search`;
    const res = await this.authenticatedFetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({
        filterGroups: [
          {
            filters: [{ propertyName: "email", operator: "EQ", value: email }],
          },
        ],
        properties: ["email", "firstname", "lastname"],
        limit: 1,
      }),
    });
    if (!res.ok) {
      throw new Error(`hubspot: ${res.status} ${res.statusText}`);
    }
    const json = (await res.json()) as {
      results?: Array<HubSpotObjectResponse>;
    };
    return json.results?.[0] ?? null;
  }

  async createContact(properties: Record<string, string>): Promise<HubSpotObjectResponse> {
    const url = `${HUBSPOT_API_ROOT}/crm/v3/objects/contacts`;
    const res = await this.authenticatedFetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({
        properties: coercePropertiesToStrings(properties),
      }),
    });

    if (!res.ok) {
      throw new Error(`hubspot: ${res.status} ${res.statusText}`);
    }

    const json = (await res.json()) as HubSpotObjectResponse;
    return { id: json.id, properties: json.properties ?? {} };
  }

  async updateCompany(
    companyId: string,
    properties: Record<string, string | boolean | number>,
  ): Promise<HubSpotObjectResponse> {
    const url = `${HUBSPOT_API_ROOT}/crm/v3/objects/companies/${encodeURIComponent(companyId)}`;
    const res = await this.authenticatedFetch(url, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({
        properties: coercePropertiesToStrings(properties),
      }),
    });

    if (!res.ok) {
      throw new Error(`hubspot: ${res.status} ${res.statusText}`);
    }

    const json = (await res.json()) as HubSpotObjectResponse;
    return { id: json.id, properties: json.properties ?? {} };
  }

  async associateContactWithCompany(companyId: string, contactId: string): Promise<void> {
    const url = `${HUBSPOT_API_ROOT}/crm/v4/objects/companies/${encodeURIComponent(companyId)}/associations/default/contacts/${encodeURIComponent(contactId)}`;
    const res = await this.authenticatedFetch(url, {
      method: "PUT",
      headers: { Accept: "application/json" },
    });

    if (!res.ok) {
      throw new Error(`hubspot: ${res.status} ${res.statusText}`);
    }
  }

  async searchCompaniesByMarker(
    markerProperty: string,
    markerValue: string,
    operator: "EQ" | "CONTAINS_TOKEN" = "EQ",
  ): Promise<Array<HubSpotObjectResponse>> {
    const url = `${HUBSPOT_API_ROOT}/crm/v3/objects/companies/search`;
    const body = {
      filterGroups: [
        {
          filters: [
            {
              propertyName: markerProperty,
              operator,
              value: markerValue,
            },
          ],
        },
      ],
      properties: [markerProperty, "name", "domain", "hs_is_target_account"],
      limit: 100,
    };

    const res = await this.authenticatedFetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify(body),
    });

    if (!res.ok) {
      throw new Error(`hubspot: ${res.status} ${res.statusText}`);
    }

    const json = (await res.json()) as {
      results?: Array<HubSpotObjectResponse>;
    };
    return (json.results ?? []).map((r) => ({
      id: r.id,
      properties: r.properties ?? {},
    }));
  }
}
