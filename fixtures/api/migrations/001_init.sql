CREATE TABLE orders (
  id             SERIAL PRIMARY KEY,
  customer       TEXT NOT NULL,
  discount_cents INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE order_items (
  id               SERIAL PRIMARY KEY,
  order_id         INTEGER NOT NULL REFERENCES orders (id),
  name             TEXT NOT NULL,
  quantity         INTEGER NOT NULL,
  unit_price_cents INTEGER NOT NULL
);
