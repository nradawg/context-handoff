import { expect } from 'vitest';
import { HandoffError, type HandoffErrorCode } from '../src/index.js';

/**
 * Asserts that `fn` throws a HandoffError with the given code and returns it,
 * so a test can go on to assert about the message and the details.
 */
export function expectRefusal(fn: () => unknown, code: HandoffErrorCode): HandoffError {
  let caught: unknown;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  expect(caught, `expected a HandoffError with code ${code}, but nothing was thrown`).toBeInstanceOf(
    HandoffError,
  );
  const err = caught as HandoffError;
  expect(err.code, `wrong refusal code. message was: ${err.message}`).toBe(code);
  return err;
}

/** A return envelope as a child would emit it, before any validation. */
export function childReturn(
  handoffId: string,
  citations: unknown[],
  extra: Record<string, unknown> = {},
): unknown {
  return { handoffId, citations, ...extra };
}
