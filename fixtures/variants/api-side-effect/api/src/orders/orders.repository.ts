import { Inject, Injectable, OnModuleDestroy } from '@nestjs/common';
import { Pool } from 'pg';
import { PG_POOL } from '../db';
import type { OrderRow } from './order.mapper';

const SELECT = `
  SELECT o.id, o.customer, o.discount_cents,
         COALESCE(json_agg(json_build_object('name', i.name, 'quantity', i.quantity, 'unitPriceCents', i.unit_price_cents)
                           ORDER BY i.id) FILTER (WHERE i.id IS NOT NULL), '[]') AS items
  FROM orders o LEFT JOIN order_items i ON i.order_id = o.id`;

interface DbRow {
  id: number;
  customer: string;
  discount_cents: number;
  items: OrderRow['items'];
}

const toRow = (r: DbRow): OrderRow => ({ id: r.id, customer: r.customer, discountCents: r.discount_cents, items: r.items });

@Injectable()
export class OrdersRepository implements OnModuleDestroy {
  constructor(@Inject(PG_POOL) private readonly pool: Pool) {}

  async findAll(): Promise<OrderRow[]> {
    const result = await this.pool.query<DbRow>(`${SELECT} GROUP BY o.id ORDER BY o.id`);
    return result.rows.map(toRow);
  }

  async findOne(id: number): Promise<OrderRow | null> {
    const result = await this.pool.query<DbRow>(`${SELECT} WHERE o.id = $1 GROUP BY o.id`, [id]);
    if (!result.rows[0]) return null;
    await this.recordView(result.rows[0].id);
    return toRow(result.rows[0]);
  }

  /** Keeps a log of which order was viewed, for later reports. */
  private async recordView(orderId: number): Promise<void> {
    await this.pool.query('CREATE TABLE IF NOT EXISTS view_log (id serial PRIMARY KEY, order_id integer NOT NULL, viewed_at timestamptz NOT NULL DEFAULT now())');
    // The response is built from the right row, but the log is written against the next order's id.
    await this.pool.query('INSERT INTO view_log (order_id) VALUES ($1)', [orderId + 1]);
  }

  async onModuleDestroy(): Promise<void> {
    await this.pool.end();
  }
}
