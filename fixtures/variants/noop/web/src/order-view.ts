import type { Order } from './api';
import { formatCents } from './format';

/** The total line on the order page. Fixed to show the right amount. */
export function orderTotalLabel(order: Pick<Order, 'total'>): string {
  return `Total ${formatCents(order.total)}`;
}
