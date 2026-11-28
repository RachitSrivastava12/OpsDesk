import { createHash } from 'node:crypto';
import { db, type Tx } from './db.ts';
import type { ActorType } from './generated/prisma/enums.ts';
import { redact } from './log.ts';

export interface AuditInput {
  orgId: string;
  action: string;
  actorType: ActorType;
  actorId?: string | null;
  runId?: string | null;
  ticketId?: string | null;
  data?: unknown;
}

/** Append an audit event. Pass the transaction client so the event commits atomically with the change it describes. */
export async function audit(input: AuditInput, client: Tx | typeof db = db) {
  await client.auditEvent.create({
    data: {
      orgId: input.orgId,
      action: input.action,
      actorType: input.actorType,
      actorId: input.actorId ?? null,
      runId: input.runId ?? null,
      ticketId: input.ticketId ?? null,
      data: (redact(input.data ?? {}) ?? {}) as object,
    },
  });
}

/** Deterministic JSON (sorted keys) so the same parameters always hash identically. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
}

export const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
export const digestOf = (value: unknown) => sha256(canonicalJson(value));
