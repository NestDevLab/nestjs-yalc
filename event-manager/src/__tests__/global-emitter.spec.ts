import { describe, expect, it } from '@jest/globals';
import * as errors from '@nestjs-yalc/errors/global-emitter.js';
import { EventEmitter2 } from '@nestjs/event-emitter';
import {
  createGlobalEventEmitter,
  getYalcGlobalEventEmitter,
  yalcStaticEventEmitter,
  setYalcGlobalEventEmitter,
} from '../global-emitter.js';

describe('GlobalEmitter', () => {
  it('re-exports the shared emitter and operations from Errors', () => {
    expect(yalcStaticEventEmitter).toBe(errors.yalcStaticEventEmitter);
    expect(createGlobalEventEmitter).toBe(errors.createGlobalEventEmitter);
    expect(getYalcGlobalEventEmitter).toBe(errors.getYalcGlobalEventEmitter);
    expect(setYalcGlobalEventEmitter).toBe(errors.setYalcGlobalEventEmitter);
  });

  it('should return the same instance of the event emitter', () => {
    setYalcGlobalEventEmitter(undefined);
    const eventEmitter = getYalcGlobalEventEmitter();
    expect(eventEmitter).toBe(yalcStaticEventEmitter);
    expect(getYalcGlobalEventEmitter()).toBe(eventEmitter);
  });

  it('should set the event emitter', () => {
    const eventEmitter = getYalcGlobalEventEmitter();
    const newEventEmitter = new EventEmitter2();
    setYalcGlobalEventEmitter(newEventEmitter);
    expect(getYalcGlobalEventEmitter()).toBe(newEventEmitter);
    setYalcGlobalEventEmitter(eventEmitter);
  });
});
