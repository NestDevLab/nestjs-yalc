import { isClass, isES6Class } from '../class.helper.js';
import { describe, expect, it } from '@jest/globals';

describe('Test Class Helpers', () => {
  it('should test a class correctly', () => {
    expect(isClass(class {})).toBeTruthy();
  });

  it('should test a class correctly', () => {
    expect(
      isClass(function (nothing: any) {
        nothing;
      }),
    ).toBeTruthy();
    expect(isClass(Error)).toBeTruthy();
    expect(isES6Class(Error)).toBeFalsy();
    expect(isClass(() => {})).toBeFalsy();
  });

  it('expect an instance of a class to not be a class', () => {
    expect(isClass(new (class {})())).toBeFalsy();
  });

  it('should test a class against a name', () => {
    class ExampleError extends Error {}
    expect(isClass(class Test {}, 'Test')).toBeTruthy();
    expect(isClass(class Test {}, 'Test2')).toBeFalsy();
    expect(isES6Class(class Test {}, 'Test2')).toBeFalsy();
    expect(isClass(ExampleError, ExampleError.name)).toBeTruthy();
  });
});
