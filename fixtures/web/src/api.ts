import type { components } from './api-types';

export type OrderSummary = components['schemas']['OrderSummaryDto'];

/** Shape the order page was written against. */
export interface Order {
  id: number;
  customer: string;
  total: number;
  items: { name: string; quantity: number; unitPriceCents: number }[];
}

const baseUrl = (): string => process.env.API_URL ?? 'http://localhost:3001';

export async function listOrders(): Promise<OrderSummary[]> {
  const res = await fetch(`${baseUrl()}/orders`, { cache: 'no-store' });
  if (!res.ok) throw new Error(`orders-api responded ${res.status}`);
  return (await res.json()) as OrderSummary[];
}

export async function getOrder(id: string): Promise<Order | null> {
  const res = await fetch(`${baseUrl()}/orders/${encodeURIComponent(id)}`, { cache: 'no-store' });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`orders-api responded ${res.status}`);
  return (await res.json()) as Order;
}
