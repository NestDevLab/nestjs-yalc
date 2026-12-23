import type { EventEmitter2 } from '@nestjs/event-emitter';
import {
  createErrorEmitter,
  defaultErrorEmitter,
  registerErrorSink,
} from '@nestjs-yalc/errors/error-sink.js';

export const yalcStaticEventEmitter = defaultErrorEmitter;
let eventEmitter = yalcStaticEventEmitter;

export const createGlobalEventEmitter = () => {
  eventEmitter = createErrorEmitter();
  return eventEmitter;
};

registerErrorSink(getYalcGlobalEventEmitter);

export function getYalcGlobalEventEmitter() {
  if (!eventEmitter) eventEmitter = yalcStaticEventEmitter;

  return eventEmitter;
}

/**
 * Do not use this function unless you know what you are doing.
 */
export function setYalcGlobalEventEmitter(_eventEmitter: EventEmitter2) {
  eventEmitter = _eventEmitter;
}
