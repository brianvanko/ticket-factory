import Link from 'next/link';
import { listOrders } from '../src/api';
import { formatCents } from '../src/format';

export const dynamic = 'force-dynamic';

export default async function OrdersPage() {
  const orders = await listOrders();
  return (
    <main>
      <h1>Orders</h1>
      <ul>
        {orders.map((order) => (
          <li key={order.id}>
            <Link href={`/orders/${order.id}`}>{order.customer}</Link> <span>{formatCents(order.totalCents)}</span>
          </li>
        ))}
      </ul>
    </main>
  );
}
