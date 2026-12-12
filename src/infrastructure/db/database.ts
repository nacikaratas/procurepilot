import { Kysely, PostgresDialect } from 'kysely';
import { Pool, types } from 'pg';

/** Queries are written as SQL; Kysely provides the pool, transactions and parameter binding. */
export type Database = Record<string, never>;

// BIGINT (money in minor units, counts) -> number (safe far beyond any realistic amount);
// NUMERIC stays a string (percentages are converted explicitly); DATE stays a string (no timezone shifts).
types.setTypeParser(20, (value) => Number(value));
types.setTypeParser(1700, (value) => value);
types.setTypeParser(1082, (value) => value);

export function createDatabase(databaseUrl: string, poolSize = 20): Kysely<Database> {
  return new Kysely<Database>({
    dialect: new PostgresDialect({
      pool: new Pool({ connectionString: databaseUrl, max: poolSize }),
    }),
  });
}
