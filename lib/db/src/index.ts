import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import * as schema from "./schema";

const { Pool } = pg;

export function createDatabaseClient(connectionString?: string) {
  const resolvedConnectionString = connectionString ?? process.env.DATABASE_URL;
  if (!resolvedConnectionString) {
    throw new Error(
      "DATABASE_URL must be set. Did you forget to provision a database?",
    );
  }

  const clientPool = new Pool({ connectionString: resolvedConnectionString });
  return {
    pool: clientPool,
    db: drizzle(clientPool, { schema }),
  };
}

const defaultClient = createDatabaseClient();
export const pool = defaultClient.pool;
export const db = defaultClient.db;

export * from "./schema";
