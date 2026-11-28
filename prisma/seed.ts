// Idempotent seed: upserts demo data and never deletes anything.
// - Sign-in account for the Northstar admin: password from SEED_ADMIN_PASSWORD, or generated and
//   printed once (only a scrypt hash is stored).
// - API tokens for programmatic access: SEED_ADMIN_TOKEN / SEED_VIEWER_TOKEN / SEED_ACME_ADMIN_TOKEN,
//   or generated and printed once (only SHA-256 hashes are stored).

import { randomBytes } from 'node:crypto';
import { sha256 } from '../src/audit.ts';
import { hashPassword } from '../src/auth.ts';
import { db, dbSchema } from '../src/db.ts';
import { addSampleCatalog, SAMPLE_CUSTOMERS, SAMPLE_ORDERS } from '../src/demo.ts';
import type { UserRole } from '../src/generated/prisma/enums.ts';

const printed: string[] = [];

async function member(orgId: string, email: string, name: string, role: UserRole, tokenVar: string, accountId?: string) {
  const provided = process.env[tokenVar];
  if (provided && provided.length < 24) throw new Error(`${tokenVar} must be at least 24 characters`);
  const existing = await db.user.findUnique({ where: { orgId_email: { orgId, email } } });
  const token = provided ?? (existing?.apiTokenHash ? undefined : `ods_${randomBytes(24).toString('base64url')}`);
  await db.user.upsert({
    where: { orgId_email: { orgId, email } },
    update: { role, name, ...(token ? { apiTokenHash: sha256(token) } : {}), ...(accountId ? { accountId } : {}) },
    create: { orgId, email, name, role, apiTokenHash: token ? sha256(token) : null, accountId: accountId ?? null },
  });
  if (token && !provided) printed.push(`API token  ${role.padEnd(6)} ${email}: ${token}`);
}

async function signInAccount(email: string, name: string) {
  const provided = process.env.SEED_ADMIN_PASSWORD;
  if (provided && provided.length < 10) throw new Error('SEED_ADMIN_PASSWORD must be at least 10 characters');
  const existing = await db.account.findUnique({ where: { email } });
  if (existing && !provided) return existing;
  const password = provided ?? randomBytes(12).toString('base64url');
  const account = await db.account.upsert({
    where: { email },
    update: { passwordHash: await hashPassword(password) },
    create: { email, name, passwordHash: await hashPassword(password) },
  });
  if (!provided) printed.push(`Sign-in    ${email} / ${password}`);
  return account;
}

async function org(slug: string, name: string) {
  return db.organization.upsert({ where: { slug }, update: {}, create: { slug, name, onboardingCompletedAt: new Date() } });
}

const northstar = await org('northstar', 'Northstar Outfitters');
await db.organization.updateMany({ where: { id: northstar.id, onboardingCompletedAt: null }, data: { onboardingCompletedAt: new Date() } });
await addSampleCatalog(northstar.id, SAMPLE_CUSTOMERS, SAMPLE_ORDERS);

// A second tenant with an overlapping customer email, to demonstrate tenant isolation.
const acme = await org('acme', 'Acme Home Goods');
await db.organization.updateMany({ where: { id: acme.id, onboardingCompletedAt: null }, data: { onboardingCompletedAt: new Date() } });
await addSampleCatalog(
  acme.id,
  [{ email: 'alex@example.com', name: 'Alex Morgan (Acme)' }],
  [{ number: 'AC-2001', email: 'alex@example.com', status: 'PAID', totalCents: 4500, placedDaysAgo: 3, items: [{ sku: 'MUG-SET', name: 'Stoneware Mug Set', qty: 1 }] }],
);

const admin = await signInAccount('admin@northstar.example', 'Nora Admin');
await member(northstar.id, 'admin@northstar.example', 'Nora Admin', 'ADMIN', 'SEED_ADMIN_TOKEN', admin.id);
await member(northstar.id, 'viewer@northstar.example', 'Victor Viewer', 'VIEWER', 'SEED_VIEWER_TOKEN');
await member(acme.id, 'admin@acme.example', 'Ada Acme', 'ADMIN', 'SEED_ACME_ADMIN_TOKEN');

console.log(`Seeded schema "${dbSchema}": workspaces northstar, acme; sample customers and orders.`);
if (printed.length) {
  console.log('\nNew credentials (shown once; only hashes are stored):');
  for (const line of printed) console.log(`  ${line}`);
}
await db.$disconnect();
