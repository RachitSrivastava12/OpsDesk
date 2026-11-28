import { execFileSync } from 'node:child_process';
import { testEnv } from './test-env.ts';

// Applies migrations to the dedicated test schema and clears test data from previous runs.
// Guarded so it can never touch a non-test schema.
export default async function setup() {
  Object.assign(process.env, testEnv);
  const schema = process.env.DATABASE_SCHEMA ?? '';
  if (process.env.NODE_ENV !== 'test' || !/^[a-z_]+_test$/.test(schema)) {
    throw new Error(`Refusing to run tests against schema "${schema}"`);
  }
  execFileSync('npx', ['prisma', 'migrate', 'deploy'], { stdio: 'pipe', env: process.env });
  const { db } = await import('../src/db.ts');
  try {
    const rows = await db.$queryRaw<{ tablename: string }[]>`
      SELECT tablename FROM pg_tables WHERE schemaname = ${schema} AND tablename <> '_prisma_migrations'`;
    if (rows.length) await db.$executeRawUnsafe(`TRUNCATE ${rows.map((r) => `"${schema}"."${r.tablename}"`).join(', ')} CASCADE`);
  } finally {
    await db.$disconnect();
  }
}
