import { X509Certificate } from "node:crypto";
import { Pool, type PoolConfig } from "pg";
import { getServerConfig } from "./config";

let pool: Pool | undefined;

/** node-postgres URI SSL parameters override a supplied SSL object.
 * Remove sslmode only after validating it, so custom CA verification stays active.
 */
export function databasePoolOptions(connectionString: string, cloud: boolean, caPem?: string): PoolConfig {
  const limits = { max: cloud ? 2 : 10, ...(cloud ? { connectionTimeoutMillis: 5000, idleTimeoutMillis: 10000 } : {}) };
  if (!cloud) return { connectionString, ...limits };
  const url = new URL(connectionString);
  if (url.searchParams.get("sslmode") !== "verify-full" ||
      ["sslcert", "sslkey", "sslrootcert", "ssl", "uselibpqcompat"].some(key => url.searchParams.has(key))) {
    throw new Error("Cloud database requires sslmode=verify-full without conflicting SSL options");
  }
  if (!caPem) return { connectionString, ...limits };
  const ca = caPem.trim();
  const certificates = ca.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g);
  if (!certificates?.length || ca.replace(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g, "").trim() ||
      certificates.some(cert => !new X509Certificate(cert).ca)) {
    throw new Error("Cloud database CA must contain valid CA certificates");
  }
  url.searchParams.delete("sslmode");
  return { connectionString: url.toString(), ssl: { ca, rejectUnauthorized: true }, ...limits };
}

export function getDb(): Pool {
  if (!pool) {
    const cloud = process.env.ORBIT_CLOUD_MODE === "true";
    pool = new Pool(databasePoolOptions(getServerConfig().DATABASE_URL, cloud, process.env.ORBIT_DATABASE_CA_PEM));
  }
  return pool;
}

export async function databaseHealth(): Promise<boolean> {
  const cloud = process.env.ORBIT_CLOUD_MODE === "true";
  // A cloud connection to the wrong database/schema is not healthy.
  const result = await getDb().query(cloud
    ? "SELECT 1 AS ok FROM schema_migrations WHERE version='018_cloud_recovery.sql'"
    : "SELECT 1 AS ok");
  return result.rows[0]?.ok === 1;
}
