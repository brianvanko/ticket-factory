import type { Order } from './api';
import { formatCents } from './format';

/** The total line on the order page. */
export function orderTotalLabel(order: Pick<Order, 'totalCents'>): string {
  return `Total ${formatCents(order.totalCents)}`;
}
