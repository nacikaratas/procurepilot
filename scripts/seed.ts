import { systemClock } from '../src/application/ports';
import { loadConfig } from '../src/config';
import { createDatabase } from '../src/infrastructure/db/database';
import { DemoSeeder } from '../src/infrastructure/seed/demo-seeder';

const config = loadConfig();
const db = createDatabase(config.DATABASE_URL, 2);
new DemoSeeder(db, systemClock)
  .seed()
  .then((r) => console.log(r.seeded ? 'demo data loaded' : 'demo data already present'))
  .catch((error: unknown) => {
    console.error(error);
    process.exit(1);
  })
  .finally(() => db.destroy());
