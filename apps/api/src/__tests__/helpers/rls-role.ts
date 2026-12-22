import { createDatabase, type Database, sql } from "@hap/db";

const ROLE = "hap_rls_login";
const PASSWORD = "hap_rls_login_pw";

/**
 * A database handle with production's permissions: a login role that is a member
 * of `hap_app`, without superuser or BYPASSRLS. Row-level security applies to it.
 */
export async function createRestrictedDatabase(superuserUrl: string): Promise<Database> {
  const admin = createDatabase(superuserUrl);
  await admin.transaction(async (tx) => {
    // Test files run in parallel, and concurrent GRANTs on one table collide.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('hap-rls-test-role', 0))`);
    const [role] = await tx.execute(sql`select 1 from pg_roles where rolname = ${ROLE}`);
    if (!role) {
      await tx.execute(
        sql.raw(
          `CREATE ROLE ${ROLE} LOGIN PASSWORD '${PASSWORD}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS`,
        ),
      );
    }
    await tx.execute(sql.raw(`GRANT USAGE ON SCHEMA public TO ${ROLE}`));
    await tx.execute(
      sql.raw(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${ROLE}`),
    );
    await tx.execute(sql.raw(`GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO ${ROLE}`));
    // Migration 0012 gates writes to `tenants` on hap_app membership.
    await tx.execute(sql.raw(`GRANT hap_app TO ${ROLE}`));
  });
  const url = new URL(superuserUrl);
  url.username = ROLE;
  url.password = PASSWORD;
  return createDatabase(url.toString());
}
