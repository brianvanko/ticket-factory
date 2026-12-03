import { Module } from '@nestjs/common';
import { dbProvider } from './db';
import { HealthController } from './health.controller';
import { OrdersController } from './orders/orders.controller';
import { OrdersRepository } from './orders/orders.repository';

@Module({
  controllers: [HealthController, OrdersController],
  providers: [dbProvider, OrdersRepository],
})
export class AppModule {}
