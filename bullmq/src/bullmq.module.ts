import { Module, type DynamicModule } from '@nestjs/common';
import { YalcEventService } from '@nestjs-yalc/event-manager/event.service.js';
import { YalcBullMqQueue } from './bullmq.queue.js';
import type { BullMqHandler, BullMqModuleOptions } from './bullmq.types.js';

@Module({})
export class YalcBullMqModule {
  static register<Data, Result>(
    specification: BullMqModuleOptions<Data, Result>,
  ): DynamicModule {
    const { imports, worker, ...options } = specification;
    return {
      module: YalcBullMqModule,
      imports,
      providers: [
        ...(worker ? [worker.handler] : []),
        {
          provide: YalcBullMqQueue,
          inject: [
            { token: YalcEventService, optional: true },
            ...(worker ? [worker.handler.provide] : []),
          ],
          useFactory: (
            events?: YalcEventService,
            handler?: BullMqHandler<Data, Result>,
          ) => new YalcBullMqQueue(options, handler, worker?.options, events),
        },
      ],
      exports: [YalcBullMqQueue],
    };
  }
}
