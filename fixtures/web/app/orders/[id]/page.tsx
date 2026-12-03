import { notFound } from 'next/navigation';
import { getOrder } from '../../../src/api';
import { formatCents } from '../../../src/format';
import { orderTotalLabel } from '../../../src/order-view';

export const dynamic = 'force-dynamic';

export default async function OrderPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const order = await getOrder(id);
  if (!order) notFound();
  return (
    <main>
      <h1>{`Order ${order.id}`}</h1>
      <p id="customer">{order.customer}</p>
      <ul>
        {order.items.map((item) => (
          <li key={item.name}>{`${item.quantity} x ${item.name} at ${formatCents(item.unitPriceCents)}`}</li>
        ))}
      </ul>
      <p id="total">{orderTotalLabel(order)}</p>
    </main>
  );
}
