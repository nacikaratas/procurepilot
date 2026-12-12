import { Kysely } from 'kysely';
import { Repo, UnitOfWork } from '../../application/ports';
import { Database } from './database';
import { KyselyRepo } from './repository';

const SERIALIZATION_FAILURE = '40001';
const DEADLOCK_DETECTED = '40P01';
const MAX_RETRIES = 5;

/** READ COMMITTED transactions with explicit row locks where it matters; deadlock/serialization victims retry. */
export class KyselyUnitOfWork implements UnitOfWork {
  readonly read: Repo;

  constructor(private readonly db: Kysely<Database>) {
    this.read = new KyselyRepo(db);
  }

  async run<T>(work: (repo: Repo) => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.db.transaction().execute((trx) => work(new KyselyRepo(trx)));
      } catch (error) {
        const code = (error as { code?: string }).code;
        if (
          (code !== SERIALIZATION_FAILURE && code !== DEADLOCK_DETECTED) ||
          attempt >= MAX_RETRIES
        )
          throw error;
        await new Promise((resolve) => setTimeout(resolve, Math.random() * 20 * 2 ** attempt));
      }
    }
  }
}
