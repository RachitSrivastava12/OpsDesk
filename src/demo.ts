// Sample catalog for demo workspaces and onboarding. Clearly fictional data, created only on request.

import { db, type Organization } from './db.ts';
import type { OrderStatus } from './generated/prisma/enums.ts';
import { createTicket } from './tickets.ts';

const DAY = 86_400_000;
const ago = (days: number) => new Date(Date.now() - days * DAY);

interface SampleOrder {
  number: string;
  email: string;
  status: OrderStatus;
  totalCents: number;
  placedDaysAgo: number;
  shippedDaysAgo?: number;
  deliveredDaysAgo?: number;
  items: { sku: string; name: string; qty: number }[];
}

export const SAMPLE_CUSTOMERS = [
  { email: 'alex@example.com', name: 'Alex Morgan' },
  { email: 'priya@example.com', name: 'Priya Shah' },
  { email: 'marcus@example.com', name: 'Marcus Lee' },
  { email: 'dana@example.com', name: 'Dana Kim' },
];

export const SAMPLE_ORDERS: SampleOrder[] = [
  { number: 'NS-1001', email: 'alex@example.com', status: 'PAID', totalCents: 8900, placedDaysAgo: 2, items: [{ sku: 'TENT-2P', name: 'Trailhead 2P Tent', qty: 1 }] },
  { number: 'NS-1002', email: 'alex@example.com', status: 'DELIVERED', totalCents: 14950, placedDaysAgo: 14, shippedDaysAgo: 12, deliveredDaysAgo: 9, items: [{ sku: 'JKT-RAIN-M', name: 'Storm Shell Jacket (M)', qty: 1 }] },
  { number: 'NS-1003', email: 'priya@example.com', status: 'DELIVERED', totalCents: 6400, placedDaysAgo: 60, shippedDaysAgo: 58, deliveredDaysAgo: 55, items: [{ sku: 'BOT-1L', name: 'Insulated Bottle 1L', qty: 2 }] },
  { number: 'NS-1004', email: 'priya@example.com', status: 'SHIPPED', totalCents: 12000, placedDaysAgo: 4, shippedDaysAgo: 2, items: [{ sku: 'PACK-40', name: 'Ridge 40L Pack', qty: 1 }] },
  { number: 'NS-1005', email: 'marcus@example.com', status: 'DELIVERED', totalCents: 82000, placedDaysAgo: 8, shippedDaysAgo: 6, deliveredDaysAgo: 4, items: [{ sku: 'KAYAK-SOLO', name: 'Solo Touring Kayak', qty: 1 }] },
  { number: 'NS-1006', email: 'marcus@example.com', status: 'CANCELLED', totalCents: 3500, placedDaysAgo: 20, items: [{ sku: 'SOCK-3PK', name: 'Merino Socks 3-pack', qty: 1 }] },
  { number: 'NS-1007', email: 'dana@example.com', status: 'PAID', totalCents: 21900, placedDaysAgo: 1, items: [{ sku: 'BAG-0C', name: 'Alpine 0C Sleeping Bag', qty: 1 }] },
  { number: 'NS-1008', email: 'dana@example.com', status: 'DELIVERED', totalCents: 4800, placedDaysAgo: 18, shippedDaysAgo: 16, deliveredDaysAgo: 13, items: [{ sku: 'LAMP-HD', name: 'Headlamp 400lm', qty: 1 }] },
];

/** Idempotent: creates missing sample customers and orders; never overwrites existing rows. */
export async function addSampleCatalog(orgId: string, customers = SAMPLE_CUSTOMERS, orders = SAMPLE_ORDERS) {
  const ids = new Map<string, string>();
  for (const c of customers) {
    const row = await db.customer.upsert({ where: { orgId_email: { orgId, email: c.email } }, update: {}, create: { orgId, ...c } });
    ids.set(c.email, row.id);
  }
  let created = 0;
  for (const o of orders) {
    const exists = await db.order.findUnique({ where: { orgId_number: { orgId, number: o.number } } });
    if (exists) continue;
    await db.order.create({
      data: {
        orgId,
        customerId: ids.get(o.email)!,
        number: o.number,
        status: o.status,
        totalCents: o.totalCents,
        items: o.items,
        placedAt: ago(o.placedDaysAgo),
        shippedAt: o.shippedDaysAgo === undefined ? null : ago(o.shippedDaysAgo),
        deliveredAt: o.deliveredDaysAgo === undefined ? null : ago(o.deliveredDaysAgo),
        cancelledAt: o.status === 'CANCELLED' ? ago(o.placedDaysAgo - 1) : null,
      },
    });
    created++;
  }
  return { customers: customers.length, ordersCreated: created };
}

/** Real tickets processed by the real agent (in simulated mode) so a demo workspace has activity. */
export async function createDemoTickets(org: Organization) {
  const tickets = [
    { email: 'priya@example.com', subject: 'Where is my backpack?', body: 'Hi, order NS-1004 shipped a couple of days ago but tracking has not updated. Where is it?' },
    { email: 'alex@example.com', subject: 'Refund for my jacket', body: "The Storm Shell jacket from order NS-1002 doesn't fit. Could I get a refund please?" },
    { email: 'priya@example.com', subject: 'Leaking bottles', body: 'I would like a refund for order NS-1003, both bottles leak.' },
  ];
  for (const t of tickets) await createTicket(org, t, { type: 'CUSTOMER', id: t.email });
}
