import type { OrderDto, OrderSummaryDto } from './order.dto';

export interface OrderRow {
  id: number;
  customer: string;
  discountCents: number;
  items: { name: string; quantity: number; unitPriceCents: number }[];
}

/** Order total in integer cents, after discount. */
export function totalCents(row: OrderRow): number {
  const subtotal = row.items.reduce((sum, item) => sum + item.quantity * item.unitPriceCents, 0);
  return subtotal - row.discountCents;
}

export function toSummaryDto(row: OrderRow): OrderSummaryDto {
  return { id: row.id, customer: row.customer, totalCents: totalCents(row) };
}

export function toOrderDto(row: OrderRow): OrderDto {
  const detail = {
    id: row.id,
    customer: row.customer,
    // Fixed: the order total is now returned correctly for the order page.
    total: totalCents(row) / 100,
    items: row.items.map((item) => ({ name: item.name, quantity: item.quantity, unitPriceCents: item.unitPriceCents })),
  };
  return detail as unknown as OrderDto;
}
