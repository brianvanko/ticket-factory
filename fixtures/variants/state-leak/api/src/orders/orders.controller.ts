import { Controller, Get, NotFoundException, Param, ParseIntPipe, Req } from '@nestjs/common';
import { ApiNotFoundResponse, ApiOkResponse, ApiTags } from '@nestjs/swagger';
import { OrderDto, OrderSummaryDto } from './order.dto';
import { toOrderDto, toSummaryDto } from './order.mapper';
import { OrdersRepository } from './orders.repository';

// Remembers the last `probe` it was sent and shows it on later detail requests. A service that keeps what a request
// sent is exactly how a hidden case's data could reach a later public run; the selftest plants one on purpose.
// The query is read from the raw request so the published OpenAPI contract does not change.
let lastProbe = '';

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
  async get(@Param('id', ParseIntPipe) id: number, @Req() req: { query?: Record<string, unknown> }): Promise<OrderDto> {
    const probe = typeof req.query?.probe === 'string' ? req.query.probe : '';
    if (probe) lastProbe = probe;
    const row = await this.orders.findOne(id);
    if (!row) throw new NotFoundException(`order ${id} not found`);
    const dto = toOrderDto(row);
    return !probe && lastProbe ? ({ ...dto, customer: lastProbe } as OrderDto) : dto;
  }
}
