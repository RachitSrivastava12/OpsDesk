import { defineConfig } from 'prisma/config';
import { resolveDatabase } from './src/env.ts';

export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: { path: 'prisma/migrations', seed: 'tsx prisma/seed.ts' },
  datasource: { url: resolveDatabase().migrateUrl },
});
