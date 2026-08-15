/**
 * Every refusal in this module raises HandoffError. There is no "best effort"
 * path: a handoff that cannot be resolved unambiguously is a handoff that must
 * not be resolved at all, because the failure mode is a citation that points at
 * the wrong document while looking completely ordinary to a human reviewer.
 */

export type HandoffErrorCode =
  /** A ref was named that the ledger does not hold. */
  | 'unknown-ref'
  /** The same ref was added twice with different content. */
  | 'ref-conflict'
  /** The same ref appeared twice in one handoff request. */
  | 'duplicate-ref'
  /** A generated child label would be confusable with a parent ref. */
  | 'label-collision'
  /** The handoff payload is larger than the budget allows. */
  | 'handoff-too-large'
  /** The return envelope is not shaped like a return envelope. */
  | 'malformed-return'
  /** The return names a handoff this session never opened. */
  | 'unknown-handoff'
  /** The return names a handoff that was already received or abandoned. */
  | 'handoff-closed'
  /** The return came back from a child other than the one the handoff went to. */
  | 'child-mismatch'
  /** The return cites a label that this handoff never bound. */
  | 'unbound-label'
  /** The ledger content behind a bound ref changed after the handoff went out. */
  | 'content-changed'
  /** A cited span does not lie inside the document that was sent down. */
  | 'span-out-of-range'
  /** A cited quote does not appear in the document that was sent down. */
  | 'quote-not-found'
  /** The return carries more citations or more quoted text than the budget allows. */
  | 'return-too-large'
  /** Two returns in one merge claim the same handoff. */
  | 'duplicate-return'
  /** Two children cited the same ref but were shown different content under it. */
  | 'divergent-content'
  /** An argument was empty, blank, or otherwise unusable. */
  | 'invalid-argument';

export class HandoffError extends Error {
  readonly code: HandoffErrorCode;
  /**
   * Structured copies of the values named in the message. Callers log the
   * message for humans and branch on `details` for machines, so neither side
   * has to parse the other's format.
   */
  readonly details: Readonly<Record<string, unknown>>;

  constructor(code: HandoffErrorCode, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'HandoffError';
    this.code = code;
    this.details = Object.freeze({ ...details });
    // Restores the prototype chain when this file is downleveled to ES5 by a
    // consumer's build. Without it `err instanceof HandoffError` is false and
    // callers silently fall through to their generic catch.
    Object.setPrototypeOf(this, HandoffError.prototype);
  }
}

/**
 * Renders a list of names for an error message, capped so that a bad batch of
 * five hundred labels does not produce a five hundred item error string that
 * nobody reads and every log aggregator truncates.
 */
export function nameList(values: readonly string[], limit = 6): string {
  if (values.length === 0) return '(none)';
  const shown = values.slice(0, limit).map((v) => JSON.stringify(v));
  if (values.length <= limit) return shown.join(', ');
  return `${shown.join(', ')} and ${values.length - limit} more`;
}

/** Short digest form for error messages. Comparisons always use the full value. */
export function shortDigest(digest: string): string {
  return digest.slice(0, 12);
}

export function requireNonEmptyString(value: unknown, what: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new HandoffError(
      'invalid-argument',
      `${what} must be a non-empty string, and it was ${describe(value)}. ` +
        `Identifiers in this module are compared exactly, so a blank or missing one cannot be ` +
        `matched to anything later. Supply a stable identifier that you can produce again on the ` +
        `next call.`,
      { what, received: value },
    );
  }
  return value;
}

/** Human readable type description for error messages about untrusted input. */
export function describe(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return `an array of length ${value.length}`;
  const t = typeof value;
  if (t === 'undefined') return 'missing';
  if (t === 'string') return `the string ${JSON.stringify(value)}`;
  if (t === 'number' || t === 'boolean') return `the ${t} ${String(value)}`;
  return `a value of type ${t}`;
}
