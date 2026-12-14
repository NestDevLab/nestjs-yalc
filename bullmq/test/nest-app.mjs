import 'reflect-metadata';
import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { EventModule } from '@nestjs-yalc/event-manager';
import {
  YalcBullMqModule,
  YalcBullMqQueue,
} from '../../var/dist/bullmq/src/index.js';

export function diagnostics(logger = {}) {
  const emitter = new EventEmitter2();
  const module = EventModule.forRootAsync({
    loggerProvider: { provide: Symbol('test-logger'), useValue: logger },
    eventEmitter: { provide: EventEmitter2, useValue: emitter },
  });
  return { emitter, module };
}

export async function createQueue(
  queue,
  connection,
  worker,
  options = {},
  appImports = [],
) {
  class AppModule {}
  Module({
    imports: [
      ...appImports,
      YalcBullMqModule.register({
        queue,
        connection,
        worker,
        commandTimeoutMs: 500,
        ...options,
      }),
    ],
  })(AppModule);
  const app = await NestFactory.createApplicationContext(AppModule, {
    abortOnError: false,
    logger: false,
  });
  return { app, jobs: app.get(YalcBullMqQueue) };
}
