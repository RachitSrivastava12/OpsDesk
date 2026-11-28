// AES-256-GCM authenticated encryption for integration credentials stored in the database.
//
// Keys come from the environment; credentials are never stored without one (no plaintext and no
// derived default key).
//   ENCRYPTION_KEY            current key: 32 random bytes, base64
//   ENCRYPTION_KEY_ID         id of the current key (default "k1"), written into every ciphertext
//   ENCRYPTION_KEYS_PREVIOUS  older keys still accepted for decryption: "k0:<base64>,k-old:<base64>"
//
// Format: v2:<keyId>:<iv>:<tag>:<data> (base64url). An optional "context" (e.g. "gmail:<accountId>:refresh")
// is bound as GCM associated data, so a ciphertext copied into another row or field fails to decrypt.
// Legacy v1:<iv>:<tag>:<data> values (written before key ids existed) are decrypted by trying each key.
//
// Rotation: deploy a new ENCRYPTION_KEY + ENCRYPTION_KEY_ID, move the old key to
// ENCRYPTION_KEYS_PREVIOUS, run `npm run secrets:rotate` (re-encrypts every stored credential with
// the current key), then remove the old key.

import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

const KEY_ID = /^[A-Za-z0-9_-]{1,32}$/;

function decodeKey(raw: string, name: string): Buffer {
  const buf = Buffer.from(raw, 'base64');
  if (buf.length !== 32) throw new Error(`${name} must be 32 random bytes, base64-encoded`);
  return buf;
}

function keyring(): { currentId: string; keys: Map<string, Buffer> } {
  const currentId = process.env.ENCRYPTION_KEY_ID || 'k1';
  if (!KEY_ID.test(currentId)) throw new Error('ENCRYPTION_KEY_ID must be 1-32 characters [A-Za-z0-9_-]');
  const keys = new Map<string, Buffer>([[currentId, decodeKey(process.env.ENCRYPTION_KEY ?? '', 'ENCRYPTION_KEY')]]);
  for (const entry of (process.env.ENCRYPTION_KEYS_PREVIOUS ?? '').split(',').map((e) => e.trim()).filter(Boolean)) {
    const i = entry.indexOf(':');
    const id = entry.slice(0, i);
    if (i < 1 || !KEY_ID.test(id)) throw new Error('ENCRYPTION_KEYS_PREVIOUS must be "id:base64key" pairs separated by commas');
    if (!keys.has(id)) keys.set(id, decodeKey(entry.slice(i + 1), `ENCRYPTION_KEYS_PREVIOUS[${id}]`));
  }
  return { currentId, keys };
}

export function encryptionConfigured() {
  try {
    keyring();
    return true;
  } catch {
    return false;
  }
}

export function encryptSecret(plaintext: string, context = ''): string {
  const { currentId, keys } = keyring();
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', keys.get(currentId)!, iv);
  if (context) cipher.setAAD(Buffer.from(context, 'utf8'));
  const data = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return ['v2', currentId, iv.toString('base64url'), cipher.getAuthTag().toString('base64url'), data.toString('base64url')].join(':');
}

function open(key: Buffer, iv: string, tag: string, data: string, context: string) {
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64url'));
  if (context) decipher.setAAD(Buffer.from(context, 'utf8'));
  decipher.setAuthTag(Buffer.from(tag, 'base64url'));
  return Buffer.concat([decipher.update(Buffer.from(data, 'base64url')), decipher.final()]).toString('utf8');
}

export function decryptSecret(stored: string, context = ''): string {
  const parts = stored.split(':');
  const { keys } = keyring();
  if (parts[0] === 'v2' && parts.length === 5) {
    const [, keyId, iv, tag, data] = parts as [string, string, string, string, string];
    const key = keys.get(keyId);
    if (!key) throw new Error(`Credential was encrypted with unknown key "${keyId}"; add it to ENCRYPTION_KEYS_PREVIOUS`);
    return open(key, iv, tag, data, context);
  }
  if (parts[0] === 'v1' && parts.length === 4) {
    const [, iv, tag, data] = parts as [string, string, string, string];
    for (const key of keys.values()) {
      try {
        return open(key, iv, tag, data, '');
      } catch {
        /* try the next key */
      }
    }
    throw new Error('Credential cannot be decrypted with any configured key');
  }
  throw new Error('Unrecognized secret format');
}

/** True when a stored value is not yet encrypted with the current key (used by the rotation script). */
export function needsRotation(stored: string) {
  const parts = stored.split(':');
  return !(parts[0] === 'v2' && parts[1] === keyring().currentId);
}

export const secretHint = (secret: string) => `…${secret.slice(-4)}`;
