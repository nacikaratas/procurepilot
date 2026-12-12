import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { createApp } from './create-app';
import { loadConfig } from './config';
import { createDatabase } from './infrastructure/db/database';
import { DemoSeeder } from './infrastructure/seed/demo-seeder';
import { systemClock } from './application/ports';

async function bootstrap(): Promise<void> {
  const config = loadConfig();
  const db = createDatabase(config.DATABASE_URL, config.DB_POOL_SIZE);
  if (config.SEED_DEMO) {
    const { seeded } = await new DemoSeeder(db, systemClock).seed();
    new Logger('Seed').log(seeded ? 'demo data loaded' : 'demo data already present');
  }
  const app = await createApp({ config, db });
  app.enableShutdownHooks();
  await app.listen(config.PORT);
}

bootstrap().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
