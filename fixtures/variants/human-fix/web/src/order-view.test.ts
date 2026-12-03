import { describe, expect, it } from 'vitest';
import { formatCents } from './format';
import { orderTotalLabel } from './order-view';

describe('order view', () => {
  it('formats cents as dollars', () => {
    expect(formatCents(12999)).toBe('$129.99');
    expect(formatCents(500)).toBe('$5.00');
  });

  it('labels the order total', () => {
    expect(orderTotalLabel({ totalCents: 12999 })).toBe('Total $129.99');
  });
});
