import { existsSync } from 'node:fs';

// Load .env with Node's built-in loader (no dotenv). Existing process env always wins,
// and tests never read .env so they cannot accidentally point at the application schema.
if (process.env.NODE_ENV !== 'test' && existsSync('.env')) process.loadEnvFile('.env');

const SCHEMA_NAME = /^[a-z_][a-z0-9_]{0,62}$/;

/** Resolves the PostgreSQL connection string and the dedicated application schema. */
export function resolveDatabase() {
  const raw = process.env.DATABASE_URL;
  if (!raw) throw new Error('DATABASE_URL is required');
  const url = new URL(raw);
  const schema = process.env.DATABASE_SCHEMA || url.searchParams.get('schema') || 'opsdesk_app';
  if (!SCHEMA_NAME.test(schema)) throw new Error('DATABASE_SCHEMA must be a lowercase identifier');
  if (schema === 'public') throw new Error('Refusing to use the "public" schema: it holds pre-existing data');
  url.searchParams.set('schema', schema);
  const withSchema = url.toString();
  url.searchParams.delete('schema');
  // pg does not understand ?schema=, so the runtime gets a clean URL plus the schema separately.
  return { migrateUrl: withSchema, connectionString: url.toString(), schema };
}
