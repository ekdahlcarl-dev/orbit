import { Pool } from "pg";
import { getServerConfig } from "./config";

let pool: Pool | undefined;

export function getDb(): Pool {
  if (!pool) {
    const cloud = process.env.ORBIT_CLOUD_MODE === "true";
    pool = new Pool({ connectionString: getServerConfig().DATABASE_URL, max: cloud ? 2 : 10,
      ...(cloud ? { connectionTimeoutMillis: 5000, idleTimeoutMillis: 10000 } : {}) });
  }
  return pool;
}

export async function databaseHealth(): Promise<boolean> {
  const result = await getDb().query("SELECT 1 AS ok");
  return result.rows[0]?.ok === 1;
}
