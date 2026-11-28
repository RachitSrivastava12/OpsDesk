import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from './generated/prisma/client.ts';
import { resolveDatabase } from './env.ts';

const { connectionString, schema } = resolveDatabase();

export const db = new PrismaClient({ adapter: new PrismaPg({ connectionString, max: 10 }, { schema }) });
export const dbSchema = schema;

export type Db = typeof db;
export type Tx = Parameters<Parameters<Db['$transaction']>[0]>[0];
export { Prisma } from './generated/prisma/client.ts';
export type * from './generated/prisma/client.ts';
