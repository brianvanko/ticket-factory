-- Synthetic data. No real customers. Applied after migrations on every boot.
INSERT INTO orders (id, customer, discount_cents) VALUES
  (1, 'Ada Lovelace', 0),
  (2, 'Grace Hopper', 500);

INSERT INTO order_items (order_id, name, quantity, unit_price_cents) VALUES
  (1, 'Keyboard', 1, 9999),
  (1, 'Cable', 2, 1500),
  (2, 'Monitor', 1, 5000);

SELECT setval('orders_id_seq', (SELECT max(id) FROM orders));
