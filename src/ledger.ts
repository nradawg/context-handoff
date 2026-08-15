import { createHash } from 'node:crypto';
import { HandoffError, requireNonEmptyString, shortDigest } from './errors.js';

/**
 * A document the parent holds, keyed by a ref the parent chose. The ref is
 * whatever the parent's own system already calls this thing: a URL, a row id, a
 * file path. It never travels to a child.
 */
export interface LedgerEntry {
  readonly ref: string;
  readonly content: string;
  /** sha256 of the content. Identity for the purpose of citation resolution. */
  readonly digest: string;
  /** UTF-16 code unit length, which is what span offsets are measured in. */
  readonly length: number;
  /** UTF-8 byte length, which is what handoff budgets are measured in. */
  readonly bytes: number;
  readonly meta: Readonly<Record<string, string>>;
}

export function digestOf(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

function makeEntry(ref: string, content: string, meta: Record<string, string>): LedgerEntry {
  return Object.freeze({
    ref,
    content,
    digest: digestOf(content),
    length: content.length,
    bytes: Buffer.byteLength(content, 'utf8'),
    meta: Object.freeze({ ...meta }),
  });
}

/**
 * The parent's view of every document it can delegate. Identity here is
 * content addressed on purpose.
 *
 * WHY content addressing rather than a revision counter: a revision counter
 * refuses a return that is actually correct. A parent that rewrites an entry
 * with byte identical content (a reindex, a cache refill, a retry of the same
 * fetch) has not changed what the child was shown, and failing that return
 * would train the caller to disable the check. A digest says exactly the thing
 * that matters, which is whether the words behind the ref are still the words
 * the child read.
 */
export class ContextLedger {
  private readonly entries = new Map<string, LedgerEntry>();

  /**
   * Adds a document. Re-adding the same ref with byte identical content is a
   * no-op so that idempotent loaders do not have to track what they already
   * loaded. Re-adding with different content is refused, because silently
   * accepting it is the exact move that makes an outstanding citation point at
   * a document nobody meant.
   */
  add(ref: string, content: string, meta: Record<string, string> = {}): LedgerEntry {
    requireNonEmptyString(ref, 'A ledger ref');
    if (typeof content !== 'string') {
      throw new HandoffError(
        'invalid-argument',
        `The content for ref ${JSON.stringify(ref)} must be a string, because spans, quotes and ` +
          `digests are all defined over string content. Serialize structured documents to text ` +
          `before adding them so that the child and the parent measure the same thing.`,
        { ref },
      );
    }
    const existing = this.entries.get(ref);
    const entry = makeEntry(ref, content, meta);
    if (existing) {
      if (existing.digest === entry.digest) return existing;
      throw new HandoffError(
        'ref-conflict',
        `The ref ${JSON.stringify(ref)} is already in this ledger with different content ` +
          `(held ${shortDigest(existing.digest)}, offered ${shortDigest(entry.digest)}). ` +
          `Two documents under one ref make every citation of that ref ambiguous, and the ` +
          `ambiguity is invisible downstream because both readings name a real document. ` +
          `Use a distinct ref for the new document, or call replace() if you genuinely mean to ` +
          `retire the old content and invalidate the handoffs that carry it.`,
        { ref, heldDigest: existing.digest, offeredDigest: entry.digest },
      );
    }
    this.entries.set(ref, entry);
    return entry;
  }

  /**
   * Replaces the content behind an existing ref. This is the index rebinding
   * event: the ref survives, the document under it does not. Handoffs already
   * in flight keep the old digest, so their returns are refused rather than
   * reattributed to whatever now sits at that address.
   */
  replace(ref: string, content: string): LedgerEntry {
    requireNonEmptyString(ref, 'A ledger ref');
    if (!this.entries.has(ref)) {
      throw new HandoffError(
        'unknown-ref',
        `Cannot replace ref ${JSON.stringify(ref)} because this ledger does not hold it. ` +
          `Replacing an absent ref would create it without the caller ever having decided that ` +
          `this ref names that document. Call add() if the document is new.`,
        { ref },
      );
    }
    const entry = makeEntry(ref, content, this.entries.get(ref)?.meta ?? {});
    this.entries.set(ref, entry);
    return entry;
  }

  /**
   * Drops a ref. Outstanding handoffs that bound it will refuse their returns,
   * since there is nothing left to verify a quote or a span against.
   */
  remove(ref: string): boolean {
    return this.entries.delete(ref);
  }

  get(ref: string): LedgerEntry | undefined {
    return this.entries.get(ref);
  }

  /** Throws instead of returning undefined, for the paths that cannot continue without it. */
  require(ref: string): LedgerEntry {
    const entry = this.entries.get(ref);
    if (!entry) {
      throw new HandoffError(
        'unknown-ref',
        `The ledger does not hold ref ${JSON.stringify(ref)}. A handoff can only carry documents ` +
          `the parent actually has, because the parent is the only party that can later verify ` +
          `what the child claims about them. Add the document first, or drop it from the request.`,
        { ref },
      );
    }
    return entry;
  }

  has(ref: string): boolean {
    return this.entries.has(ref);
  }

  refs(): string[] {
    return [...this.entries.keys()];
  }

  get size(): number {
    return this.entries.size;
  }
}
