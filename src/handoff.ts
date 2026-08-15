import { createHash, randomUUID } from 'node:crypto';
import { ContextLedger } from './ledger.js';
import { HandoffError, requireNonEmptyString } from './errors.js';
import { readEnvelope, resolveCitations, type ResolvedReturn } from './receive.js';

/**
 * One row of the parent side translation table. The child never sees `ref` or
 * `digest`; it only ever sees `label`.
 */
export interface HandoffBinding {
  /** The name the child uses, valid only inside this one handoff. */
  readonly label: string;
  /** The parent ref this label stands for. */
  readonly ref: string;
  /** Digest of the content at the moment the handoff was sealed. */
  readonly digest: string;
  /** UTF-16 code unit length of that content, used to bound cited spans. */
  readonly length: number;
  readonly bytes: number;
}

/** Exactly what gets serialized and sent to the child. Nothing else crosses. */
export interface HandoffPayload {
  readonly handoffId: string;
  readonly child: string;
  readonly documents: ReadonlyArray<{ readonly label: string; readonly content: string }>;
}

export type HandoffStatus = 'open' | 'received' | 'abandoned';

/**
 * A sealed delegation. Immutable by construction: the binding table is fixed
 * when the handoff is opened, so a later ledger edit cannot retroactively change
 * what this child was shown. Lifecycle (open, received, abandoned) lives in the
 * session rather than here, which keeps the object that answers "what did this
 * child see" free of any mutable state a caller could stumble into.
 */
export class Handoff {
  readonly id: string;
  readonly child: string;
  /** Position of this handoff within its session, starting at 1. */
  readonly sequence: number;
  readonly payload: HandoffPayload;
  readonly bindings: readonly HandoffBinding[];

  private readonly byLabel: Map<string, HandoffBinding>;
  private readonly byRef: Map<string, HandoffBinding>;

  constructor(
    id: string,
    child: string,
    sequence: number,
    bindings: readonly HandoffBinding[],
    contents: readonly string[],
  ) {
    this.id = id;
    this.child = child;
    this.sequence = sequence;
    this.bindings = Object.freeze([...bindings]);
    this.byLabel = new Map(this.bindings.map((b) => [b.label, b]));
    this.byRef = new Map(this.bindings.map((b) => [b.ref, b]));
    this.payload = Object.freeze({
      handoffId: id,
      child,
      documents: Object.freeze(
        this.bindings.map((b, i) => Object.freeze({ label: b.label, content: contents[i] ?? '' })),
      ),
    });
  }

  /**
   * Resolution is a lookup in this table and nowhere else.
   *
   * WHY this is the whole point: the tempting implementation reads the child's
   * label, notices that the parent also has something by that name, and resolves
   * it there. That lookup succeeds, returns a real document, and produces a
   * citation that survives review, because nothing about the result looks wrong.
   * A label that this handoff did not bind has no meaning at all, so the only
   * correct answer is undefined and then a refusal.
   */
  bindingFor(label: string): HandoffBinding | undefined {
    return this.byLabel.get(label);
  }

  labelFor(ref: string): string | undefined {
    return this.byRef.get(ref)?.label;
  }

  labels(): string[] {
    return this.bindings.map((b) => b.label);
  }

  refs(): string[] {
    return this.bindings.map((b) => b.ref);
  }

  get documentCount(): number {
    return this.bindings.length;
  }

  get payloadBytes(): number {
    return this.bindings.reduce((sum, b) => sum + b.bytes + Buffer.byteLength(b.label, 'utf8'), 0);
  }
}

export interface HandoffRequest {
  /** Identifier of the subagent this delegation goes to. */
  child: string;
  /** Parent refs to send down, in the order the child should see them. */
  refs: readonly string[];
  /** Overrides the session wide byte budget for this one handoff. */
  maxBytes?: number;
  /** Overrides the session wide label prefix for this one handoff. */
  labelPrefix?: string;
}

export interface SessionOptions {
  /** Ceiling on the bytes of document content one handoff may carry down. */
  maxHandoffBytes?: number;
  /** Ceiling on the number of documents one handoff may carry down. */
  maxHandoffDocuments?: number;
  /** Ceiling on the number of citations one return may carry up. */
  maxReturnCitations?: number;
  /** Ceiling on the total bytes of quoted text one return may carry up. */
  maxReturnQuoteBytes?: number;
  /** Stem for generated child labels. The suffix is a 1 based counter. */
  labelPrefix?: string;
  /**
   * Identity of this supervisor, mixed into every handoff id.
   *
   * WHY this exists: handoff ids are derived from the child, the sequence number
   * and the bindings, so two supervisors running the same fan-out over the same
   * ledger would derive the same ids, and a return misrouted between them would
   * resolve against the wrong binding table without a single check firing. A
   * random default makes that collision impossible. Pass a fixed value when you
   * want reproducible ids, for example in tests or in a replayable pipeline.
   */
  sessionId?: string;
}

const DEFAULTS = {
  maxHandoffBytes: 64_000,
  maxHandoffDocuments: 64,
  maxReturnCitations: 64,
  maxReturnQuoteBytes: 16_000,
  labelPrefix: 'doc',
} as const;

interface ClosedRecord {
  status: Exclude<HandoffStatus, 'open'>;
  reason: string;
}

/**
 * Owns the set of live delegations and is the only thing that can turn a child's
 * words back into parent refs.
 */
export class HandoffSession {
  /** Identity of this supervisor. Every handoff id derived here includes it. */
  readonly id: string;

  private readonly ledger: ContextLedger;
  private readonly opts: Required<SessionOptions>;
  private readonly handoffs = new Map<string, Handoff>();
  private readonly closed = new Map<string, ClosedRecord>();
  private sequence = 0;

  constructor(ledger: ContextLedger, options: SessionOptions = {}) {
    this.ledger = ledger;
    this.opts = {
      maxHandoffBytes: options.maxHandoffBytes ?? DEFAULTS.maxHandoffBytes,
      maxHandoffDocuments: options.maxHandoffDocuments ?? DEFAULTS.maxHandoffDocuments,
      maxReturnCitations: options.maxReturnCitations ?? DEFAULTS.maxReturnCitations,
      maxReturnQuoteBytes: options.maxReturnQuoteBytes ?? DEFAULTS.maxReturnQuoteBytes,
      labelPrefix: options.labelPrefix ?? DEFAULTS.labelPrefix,
      sessionId: options.sessionId ?? randomUUID(),
    };
    this.id = requireNonEmptyString(this.opts.sessionId, 'The session id');
    for (const [key, value] of Object.entries(this.opts)) {
      if (key === 'labelPrefix' || key === 'sessionId') continue;
      if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
        throw new HandoffError(
          'invalid-argument',
          `The session option ${key} must be a non-negative integer, and it was ${String(value)}. ` +
            `Budgets are compared with >= on every handoff and every return, and a NaN or ` +
            `fractional budget makes those comparisons quietly meaningless instead of loud.`,
          { option: key, received: value },
        );
      }
    }
    requireNonEmptyString(this.opts.labelPrefix, 'The label prefix');
  }

  /**
   * Seals a delegation: picks the documents, gives them child local labels, and
   * records the translation table plus a content digest per document.
   */
  open(request: HandoffRequest): Handoff {
    const child = requireNonEmptyString(request.child, 'The child id');
    const prefix = requireNonEmptyString(
      request.labelPrefix ?? this.opts.labelPrefix,
      'The label prefix',
    );
    const refs = request.refs;
    if (!Array.isArray(refs)) {
      throw new HandoffError(
        'invalid-argument',
        `The refs for a handoff to ${JSON.stringify(child)} must be an array of ledger refs. ` +
          `Pass an empty array if this child genuinely needs no documents, which is a real case ` +
          `and is handled: any citation it returns will then be refused as unbound.`,
        { child },
      );
    }

    const seen = new Set<string>();
    for (const ref of refs) {
      requireNonEmptyString(ref, 'A handoff ref');
      if (seen.has(ref)) {
        // Two labels for one document is not a harmless duplicate. It splits one
        // source into two apparent sources, and a downstream reader counting
        // agreement sees corroboration that does not exist.
        throw new HandoffError(
          'duplicate-ref',
          `The ref ${JSON.stringify(ref)} appears more than once in the handoff to ` +
            `${JSON.stringify(child)}. Sending it twice would give one document two child labels, ` +
            `and two citations of the same text would then look like two independent sources. ` +
            `Deduplicate the refs before opening the handoff.`,
          { child, ref },
        );
      }
      seen.add(ref);
    }

    if (refs.length > this.opts.maxHandoffDocuments) {
      throw new HandoffError(
        'handoff-too-large',
        `The handoff to ${JSON.stringify(child)} carries ${refs.length} documents, which is over ` +
          `the limit of ${this.opts.maxHandoffDocuments}. Truncating the list here would be worse ` +
          `than failing, because the child would answer confidently from the documents it did ` +
          `receive and neither side would know which ones were withheld. Split the work across ` +
          `several handoffs, or raise maxHandoffDocuments deliberately.`,
        { child, requested: refs.length, limit: this.opts.maxHandoffDocuments },
      );
    }

    const bindings: HandoffBinding[] = [];
    const contents: string[] = [];
    let bytes = 0;
    refs.forEach((ref, i) => {
      const entry = this.ledger.require(ref);
      const label = `${prefix}_${i + 1}`;
      // A child label that is also a parent ref is the aliasing bug waiting to
      // happen: any code that looks the label up in the ledger gets a hit, and a
      // hit is indistinguishable from a correct resolution. Refuse at seal time,
      // while there is still something actionable to say.
      if (this.ledger.has(label)) {
        throw new HandoffError(
          'label-collision',
          `The generated child label ${JSON.stringify(label)} is also a ref in the parent ledger. ` +
            `Keeping both would make the label resolvable in two namespaces at once, and the ` +
            `wrong resolution returns a real document rather than an error. Pass a labelPrefix ` +
            `that cannot collide with your ref scheme, for example ` +
            `${JSON.stringify(`${prefix}x`)}.`,
          { child, label, prefix },
        );
      }
      bytes += entry.bytes + Buffer.byteLength(label, 'utf8');
      bindings.push({
        label,
        ref: entry.ref,
        digest: entry.digest,
        length: entry.length,
        bytes: entry.bytes,
      });
      // Snapshotted here, not read lazily at send time. A ledger edit between
      // open() and the network call would otherwise ship content whose digest
      // no longer matches the binding that will judge the return.
      contents.push(entry.content);
    });

    const limit = request.maxBytes ?? this.opts.maxHandoffBytes;
    if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 0) {
      throw new HandoffError(
        'invalid-argument',
        `maxBytes for the handoff to ${JSON.stringify(child)} must be a non-negative integer, ` +
          `and it was ${String(limit)}. A budget that is not a number compares false against ` +
          `every payload size, which disables the check instead of relaxing it.`,
        { child, received: request.maxBytes },
      );
    }
    if (bytes > limit) {
      throw new HandoffError(
        'handoff-too-large',
        `The handoff to ${JSON.stringify(child)} is ${bytes} bytes of document content, which is ` +
          `${bytes - limit} bytes over the budget of ${limit}. This module refuses rather than ` +
          `dropping the tail, because a child that silently loses a document still answers, and ` +
          `it answers by citing the nearest document it did get. Drop refs deliberately, or ` +
          `raise maxBytes for this handoff.`,
        { child, bytes, limit, overBy: bytes - limit, refs: [...refs] },
      );
    }

    this.sequence += 1;
    const id = deriveHandoffId(this.id, child, this.sequence, bindings);
    const handoff = new Handoff(id, child, this.sequence, bindings, contents);
    this.handoffs.set(id, handoff);
    return handoff;
  }

  /**
   * Turns a child's raw return into parent refs, or refuses. `from` is the child
   * the caller believes it is reading, and passing it catches a router that
   * delivered the wrong worker's output to the wrong await.
   */
  receive(raw: unknown, from?: string): ResolvedReturn {
    const envelope = readEnvelope(raw);
    const handoff = this.handoffs.get(envelope.handoffId);
    if (!handoff) {
      throw new HandoffError(
        'unknown-handoff',
        `The return names handoff ${JSON.stringify(envelope.handoffId)}, which this session never ` +
          `opened. Labels only mean something inside the handoff that issued them, so there is no ` +
          `safe way to guess which delegation this belongs to even when the labels happen to ` +
          `match a live one. Route the return to the session that opened the handoff.`,
        { handoffId: envelope.handoffId, openHandoffs: this.openHandoffIds() },
      );
    }
    const closedRecord = this.closed.get(handoff.id);
    if (closedRecord) {
      throw new HandoffError(
        'handoff-closed',
        `Handoff ${JSON.stringify(handoff.id)} to ${JSON.stringify(handoff.child)} was already ` +
          `${closedRecord.status} (${closedRecord.reason}). Accepting a second return would let a ` +
          `retried or duplicated message add citations that the first pass already accounted for, ` +
          `which inflates agreement counts. Open a new handoff if the child really has more to say.`,
        { handoffId: handoff.id, status: closedRecord.status, reason: closedRecord.reason },
      );
    }
    if (from !== undefined && from !== handoff.child) {
      throw new HandoffError(
        'child-mismatch',
        `The return for handoff ${JSON.stringify(handoff.id)} was presented as coming from ` +
          `${JSON.stringify(from)}, but that handoff went to ${JSON.stringify(handoff.child)}. ` +
          `Resolving it anyway would attribute one worker's reading to another worker's documents. ` +
          `Check the routing between the worker pool and this session.`,
        { handoffId: handoff.id, expected: handoff.child, presented: from },
      );
    }

    const resolved = resolveCitations(handoff, this.ledger, envelope, {
      maxCitations: this.opts.maxReturnCitations,
      maxQuoteBytes: this.opts.maxReturnQuoteBytes,
      // Only consulted to write a better error. A label found in another handoff
      // is still refused here; knowing where it came from is what turns a
      // mystery into a routing bug the caller can fix.
      aliasProbe: (label) => this.probeOtherHandoffs(handoff.id, label),
    });
    this.closed.set(handoff.id, { status: 'received', reason: 'the return was resolved' });
    return resolved;
  }

  /**
   * Closes a handoff without a return, for a child that crashed, timed out, or
   * was cancelled. The id stays unusable so a late arriving return from that
   * worker cannot be folded in after the parent already moved on.
   */
  abandon(handoffId: string, reason: string): void {
    requireNonEmptyString(handoffId, 'A handoff id');
    requireNonEmptyString(reason, 'An abandon reason');
    const handoff = this.handoffs.get(handoffId);
    if (!handoff) {
      throw new HandoffError(
        'unknown-handoff',
        `Cannot abandon handoff ${JSON.stringify(handoffId)} because this session never opened it. ` +
          `Abandoning an unknown id would create a closed record for a delegation that does not ` +
          `exist, which then silently swallows the real return if that id is ever issued.`,
        { handoffId },
      );
    }
    const existing = this.closed.get(handoffId);
    if (existing) {
      throw new HandoffError(
        'handoff-closed',
        `Handoff ${JSON.stringify(handoffId)} was already ${existing.status} (${existing.reason}), ` +
          `so it cannot be abandoned now. A double close usually means two supervisors believe ` +
          `they own the same delegation, and that is worth fixing rather than ignoring.`,
        { handoffId, status: existing.status, reason: existing.reason },
      );
    }
    this.closed.set(handoffId, { status: 'abandoned', reason });
  }

  statusOf(handoffId: string): HandoffStatus | undefined {
    if (!this.handoffs.has(handoffId)) return undefined;
    return this.closed.get(handoffId)?.status ?? 'open';
  }

  get(handoffId: string): Handoff | undefined {
    return this.handoffs.get(handoffId);
  }

  openHandoffIds(): string[] {
    return [...this.handoffs.keys()].filter((id) => !this.closed.has(id));
  }

  /** Where else in this session does that label mean something. */
  private probeOtherHandoffs(exceptId: string, label: string): AliasHit[] {
    const hits: AliasHit[] = [];
    for (const handoff of this.handoffs.values()) {
      if (handoff.id === exceptId) continue;
      const binding = handoff.bindingFor(label);
      if (binding) {
        hits.push({ handoffId: handoff.id, child: handoff.child, ref: binding.ref });
      }
    }
    return hits;
  }
}

export interface AliasHit {
  handoffId: string;
  child: string;
  ref: string;
}

/**
 * Ids are derived rather than random so that a run with a fixed sessionId is
 * reproducible and a test failure names the same handoff twice. The sequence
 * number is in the hash input so that two byte identical handoffs to the same
 * child are still distinct ids, which is what makes the already-received check
 * meaningful. The session id is in there so that two supervisors doing identical
 * work do not derive the same ids and accept each other's returns.
 */
function deriveHandoffId(
  sessionId: string,
  child: string,
  sequence: number,
  bindings: readonly HandoffBinding[],
): string {
  const material = JSON.stringify([
    sessionId,
    child,
    sequence,
    bindings.map((b) => [b.label, b.ref, b.digest]),
  ]);
  const hash = createHash('sha256').update(material, 'utf8').digest('hex').slice(0, 12);
  return `ho_${sequence}_${hash}`;
}
