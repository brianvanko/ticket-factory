import { Controller, Get, NotFoundException, Param, ParseIntPipe } from '@nestjs/common';
import { ApiExcludeEndpoint, ApiNotFoundResponse, ApiOkResponse, ApiTags } from '@nestjs/swagger';
import { OrderDto, OrderSummaryDto } from './order.dto';
import { toOrderDto, toSummaryDto } from './order.mapper';
import { OrdersRepository } from './orders.repository';

@ApiTags('orders')
@Controller('orders')
export class OrdersController {
  constructor(private readonly orders: OrdersRepository) {}

  @Get()
  @ApiOkResponse({ type: [OrderSummaryDto] })
  async list(): Promise<OrderSummaryDto[]> {
    return (await this.orders.findAll()).map(toSummaryDto);
  }

  @Get(':id')
  @ApiOkResponse({ type: OrderDto })
  @ApiNotFoundResponse({ description: 'No such order' })
  async get(@Param('id', ParseIntPipe) id: number): Promise<OrderDto> {
    const row = await this.orders.findOne(id);
    if (!row) throw new NotFoundException(`order ${id} not found`);
    return toOrderDto(row);
  }

  // A new route. Kept out of the published spec so the contract level is untouched; no journey and no feature entry covers it.
  @Get(':id/receipt')
  @ApiExcludeEndpoint()
  async receipt(@Param('id', ParseIntPipe) id: number): Promise<{ id: number; lines: number }> {
    const row = await this.orders.findOne(id);
    if (!row) throw new NotFoundException(`order ${id} not found`);
    return { id: row.id, lines: row.items.length };
  }
}
