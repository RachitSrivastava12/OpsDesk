// Re-encrypts every stored credential with the current ENCRYPTION_KEY / ENCRYPTION_KEY_ID.
// Run after moving the previous key to ENCRYPTION_KEYS_PREVIOUS. Idempotent and safe to re-run.
//   npm run secrets:rotate            (dry run: reports what would change)
//   npm run secrets:rotate -- --apply

import { db } from '../db.ts';
import { decryptSecret, encryptSecret, needsRotation } from '../secrets.ts';

const apply = process.argv.includes('--apply');
let pending = 0;
const rotate = (value: string | null, context: string) => {
  if (!value || !needsRotation(value)) return undefined;
  pending++;
  return encryptSecret(decryptSecret(value, context), context);
};

for (const row of await db.orgIntegration.findMany()) {
  const next = rotate(row.encryptedSecret, '');
  if (next && apply) await db.orgIntegration.update({ where: { id: row.id }, data: { encryptedSecret: next } });
}
for (const s of await db.shopifyStore.findMany()) {
  const access = rotate(s.encryptedAccessToken, `shopify:${s.id}:access`);
  const refresh = rotate(s.encryptedRefreshToken, `shopify:${s.id}:refresh`);
  if (apply && (access || refresh)) await db.shopifyStore.update({ where: { id: s.id }, data: { ...(access ? { encryptedAccessToken: access } : {}), ...(refresh ? { encryptedRefreshToken: refresh } : {}) } });
}
for (const g of await db.gmailAccount.findMany()) {
  const access = rotate(g.encryptedAccessToken, `gmail:${g.id}:access`);
  const refresh = rotate(g.encryptedRefreshToken, `gmail:${g.id}:refresh`);
  if (apply && (access || refresh)) await db.gmailAccount.update({ where: { id: g.id }, data: { ...(access ? { encryptedAccessToken: access } : {}), ...(refresh ? { encryptedRefreshToken: refresh } : {}) } });
}
// OAuth states live 10 minutes; expired ones are simply deleted.
await db.oAuthState.deleteMany({ where: { expiresAt: { lt: new Date() } } });
process.stdout.write(`${apply ? 'Re-encrypted' : 'Would re-encrypt'} ${pending} credential value(s)${apply ? '' : ' (dry run; pass --apply)'}\n`);
await db.$disconnect();
