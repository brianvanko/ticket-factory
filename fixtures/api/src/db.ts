import { Pool } from 'pg';

export const PG_POOL = 'PG_POOL';

/** The pool connects lazily, so the app can be built without a database. */
export const dbProvider = {
  provide: PG_POOL,
  useFactory: (): Pool => new Pool({ connectionString: process.env.DATABASE_URL }),
};
