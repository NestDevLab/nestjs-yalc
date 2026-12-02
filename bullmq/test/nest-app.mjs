import 'reflect-metadata';
import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import {
  YalcBullMqModule,
  YalcBullMqQueue,
} from '../../var/dist/bullmq/src/index.js';

export async function createQueue(queue, connection, worker, options = {}) {
  class AppModule {}
  Module({
    imports: [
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
