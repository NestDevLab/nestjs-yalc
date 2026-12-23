import { EventEmitter2 } from '@nestjs/event-emitter';

// Keep the same emitter for listeners attached before EventManager loads.
export function createErrorEmitter() {
  return new EventEmitter2({ maxListeners: 1000, wildcard: true });
}

export const defaultErrorEmitter = createErrorEmitter();
let resolveSink = () => defaultErrorEmitter;

export function registerErrorSink(sink: () => EventEmitter2) {
  resolveSink = sink;
}

export function getErrorSink() {
  return resolveSink();
}
