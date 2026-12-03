import { toOrderDto, toSummaryDto, totalCents, type OrderRow } from './order.mapper';

const row: OrderRow = {
  id: 1,
  customer: 'Ada Lovelace',
  discountCents: 0,
  items: [
    { name: 'Keyboard', quantity: 1, unitPriceCents: 9999 },
    { name: 'Cable', quantity: 2, unitPriceCents: 1500 },
  ],
};

describe('order mapper', () => {
  it('totals items in cents', () => {
    expect(totalCents(row)).toBe(12999);
  });

  it('subtracts the discount', () => {
    expect(totalCents({ ...row, discountCents: 500 })).toBe(12499);
  });

  it('maps a summary', () => {
    expect(toSummaryDto(row)).toEqual({ id: 1, customer: 'Ada Lovelace', totalCents: 12999 });
  });

  it('maps order detail', () => {
    const dto = toOrderDto(row);
    expect(dto.customer).toBe('Ada Lovelace');
    expect(dto.items).toHaveLength(2);
    expect(dto.totalCents).toBe(12999);
    expect(dto).not.toHaveProperty('total');
  });
});
