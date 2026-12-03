import { ApiProperty } from '@nestjs/swagger';

export class OrderItemDto {
  @ApiProperty({ example: 'Keyboard' })
  name!: string;

  @ApiProperty({ example: 1 })
  quantity!: number;

  @ApiProperty({ example: 12999, description: 'Unit price in integer cents' })
  unitPriceCents!: number;
}

export class OrderSummaryDto {
  @ApiProperty({ example: 1 })
  id!: number;

  @ApiProperty({ example: 'Ada Lovelace' })
  customer!: string;

  @ApiProperty({ example: 12999, description: 'Order total in integer cents, after discount' })
  totalCents!: number;
}

export class OrderDto extends OrderSummaryDto {
  @ApiProperty({ type: [OrderItemDto] })
  items!: OrderItemDto[];
}
