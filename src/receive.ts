import type { AliasHit, Handoff } from './handoff.js';
import type { ContextLedger } from './ledger.js';
import { HandoffError, describe, nameList, shortDigest } from './errors.js';

/** A citation exactly as the child wrote it, in the child's own label space. */
export interface RawCitation {
  readonly label: string;
  readonly span?: readonly [number, number];
  readonly quote?: string;
  readonly note?: string;
}

/** A return envelope after structural checking but before any resolution. */
export interface ReturnEnvelope {
  readonly handoffId: string;
  readonly citations: readonly RawCitation[];
  readonly summary?: string;
}

/**
 * A citation after resolution. `ref` is the parent's own identifier and is the
 * only field anything downstream should key on. `childLabel` is kept for
 * debugging and for showing a human what the child actually wrote, and it is
 * deliberately never used as a key anywhere in this module.
 */
export interface ResolvedCitation {
  readonly ref: string;
  readonly digest: string;
  readonly child: string;
  readonly handoffId: string;
  readonly childLabel: string;
  readonly span?: readonly [number, number];
  readonly quote?: string;
  readonly note?: string;
  /**
   * How many times the quote occurs in the document, present only when the
   * child gave a quote without a span. Anything above 1 means the span could
   * not be pinned down, and `span` is left undefined rather than guessed at the
   * first match.
   */
  readonly quoteOccurrences?: number;
}

export interface ResolvedReturn {
  readonly handoffId: string;
  readonly child: string;
  readonly citations: readonly ResolvedCitation[];
  readonly summary?: string;
}

export interface ResolveContext {
  readonly maxCitations: number;
  readonly maxQuoteBytes: number;
  /** Used only to explain a refusal. It never changes the outcome. */
  readonly aliasProbe?: (label: string) => AliasHit[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Structural validation of whatever came back over the wire. The input is
 * assumed to be parsed JSON from a language model, which means every field is a
 * suggestion rather than a guarantee, and none of the shapes may be trusted
 * because they typecheck at the call site.
 */
export function readEnvelope(raw: unknown): ReturnEnvelope {
  if (typeof raw === 'string') {
    throw new HandoffError(
      'malformed-return',
      `The return was passed as a string. This module does not parse it for you, because a ` +
        `parse failure and a validation failure need different handling: one is a broken ` +
        `transport and the other is a child that answered badly. Call JSON.parse yourself and ` +
        `pass the result.`,
      { received: 'string' },
    );
  }
  if (!isRecord(raw)) {
    throw new HandoffError(
      'malformed-return',
      `A return envelope must be an object with a handoffId and a citations array, and this was ` +
        `${describe(raw)}. Without a handoffId there is no way to know which delegation produced ` +
        `it, and the labels inside are meaningless until that is known.`,
      { received: raw },
    );
  }

  const handoffId = raw['handoffId'];
  if (typeof handoffId !== 'string' || handoffId === '') {
    throw new HandoffError(
      'malformed-return',
      `The return envelope has no usable handoffId (it was ${describe(handoffId)}). Two live ` +
        `handoffs can both have a label called doc_1 meaning different documents, so the ` +
        `handoffId is the only thing that says which table to read the labels in. Echo the ` +
        `handoffId from the payload you sent down.`,
      { received: handoffId },
    );
  }

  const rawCitations = raw['citations'];
  if (!Array.isArray(rawCitations)) {
    throw new HandoffError(
      'malformed-return',
      `The return for handoff ${JSON.stringify(handoffId)} has no citations array (it was ` +
        `${describe(rawCitations)}). Pass an empty array for a child that found nothing, so that ` +
        `"it cited nothing" and "the field went missing" stay distinguishable.`,
      { handoffId, received: rawCitations },
    );
  }

  const citations: RawCitation[] = rawCitations.map((item, i) =>
    readCitation(item, i, handoffId),
  );

  const summary = raw['summary'];
  if (summary !== undefined && typeof summary !== 'string') {
    throw new HandoffError(
      'malformed-return',
      `The summary in the return for handoff ${JSON.stringify(handoffId)} must be a string when ` +
        `present, and it was ${describe(summary)}. Omit the field entirely if the child produced ` +
        `no summary.`,
      { handoffId, received: summary },
    );
  }

  return summary === undefined
    ? { handoffId, citations }
    : { handoffId, citations, summary };
}

function readCitation(item: unknown, i: number, handoffId: string): RawCitation {
  const where = `citation ${i} in the return for handoff ${JSON.stringify(handoffId)}`;
  if (!isRecord(item)) {
    throw new HandoffError(
      'malformed-return',
      `${where} is ${describe(item)}, not an object. Each citation must be an object with at ` +
        `least a label naming one of the documents this child was given.`,
      { handoffId, index: i, received: item },
    );
  }
  const label = item['label'];
  if (typeof label !== 'string' || label === '') {
    throw new HandoffError(
      'malformed-return',
      `${where} has no usable label (it was ${describe(label)}). A citation without a label points ` +
        `at nothing, and there is no default document to fall back on because the child was given ` +
        `several. Drop the citation or fix the child's output format.`,
      { handoffId, index: i, received: label },
    );
  }

  const result: { label: string; span?: readonly [number, number]; quote?: string; note?: string } = {
    label,
  };

  const span = item['span'];
  if (span !== undefined) {
    if (!Array.isArray(span) || span.length !== 2) {
      throw new HandoffError(
        'malformed-return',
        `${where} has a span that is ${describe(span)} rather than a two element array of ` +
          `offsets. Spans are written as [start, end] in UTF-16 code units over the exact text ` +
          `that was sent down.`,
        { handoffId, index: i, label, received: span },
      );
    }
    const [start, end] = span as unknown[];
    if (!Number.isInteger(start) || !Number.isInteger(end)) {
      throw new HandoffError(
        'malformed-return',
        `${where} has a span with non-integer offsets (${describe(start)} and ${describe(end)}). ` +
          `A fractional or NaN offset compares false against every bound, which would let an ` +
          `out of range span through the checks below instead of failing them.`,
        { handoffId, index: i, label, received: span },
      );
    }
    result.span = [start as number, end as number] as const;
  }

  const quote = item['quote'];
  if (quote !== undefined) {
    if (typeof quote !== 'string') {
      throw new HandoffError(
        'malformed-return',
        `${where} has a quote that is ${describe(quote)} rather than a string. The quote is ` +
          `checked character for character against the document, so it has to be the text itself.`,
        { handoffId, index: i, label, received: quote },
      );
    }
    if (quote === '') {
      // An empty quote matches at every offset, so it would verify against any
      // document at all. That is the opposite of evidence.
      throw new HandoffError(
        'malformed-return',
        `${where} has an empty quote. An empty string occurs in every document at every offset, ` +
          `so it would pass verification against the wrong document just as happily as the right ` +
          `one. Omit the quote field if the child is citing a document rather than a passage.`,
        { handoffId, index: i, label },
      );
    }
    result.quote = quote;
  }

  const note = item['note'];
  if (note !== undefined) {
    if (typeof note !== 'string') {
      throw new HandoffError(
        'malformed-return',
        `${where} has a note that is ${describe(note)} rather than a string. Notes are carried ` +
          `through untouched, so they have to be text.`,
        { handoffId, index: i, label, received: note },
      );
    }
    result.note = note;
  }

  return result;
}

/**
 * Turns child labels into parent refs through one specific handoff's binding
 * table, verifying along the way that the document behind each ref is still the
 * document the child was shown.
 */
export function resolveCitations(
  handoff: Handoff,
  ledger: ContextLedger,
  envelope: ReturnEnvelope,
  ctx: ResolveContext,
): ResolvedReturn {
  if (envelope.citations.length > ctx.maxCitations) {
    throw new HandoffError(
      'return-too-large',
      `The return from ${JSON.stringify(handoff.child)} carries ${envelope.citations.length} ` +
        `citations, over the limit of ${ctx.maxCitations}. Keeping the first ${ctx.maxCitations} ` +
        `would silently discard evidence that a later merge would have counted, and the merged ` +
        `result would look complete. Raise maxReturnCitations if this child is legitimately that ` +
        `thorough.`,
      {
        handoffId: handoff.id,
        child: handoff.child,
        count: envelope.citations.length,
        limit: ctx.maxCitations,
      },
    );
  }

  let quoteBytes = 0;
  const citations: ResolvedCitation[] = envelope.citations.map((raw) => {
    const binding = handoff.bindingFor(raw.label);
    if (!binding) {
      const hits = ctx.aliasProbe?.(raw.label) ?? [];
      const elsewhere =
        hits.length > 0
          ? `That label does bind in ${describeHits(hits)}, ` +
            `so this is most likely a return routed to the wrong handoff or a child that was shown ` +
            `another child's context. Resolving it there would attribute this child's reading to a ` +
            `document it never saw.`
          : `A label only means something inside the handoff that issued it, and there is no parent ` +
            `side name to fall back on, so nothing can be resolved from it. Either the child ` +
            `invented the label or its prompt leaked an identifier it was never given.`;
      throw new HandoffError(
        'unbound-label',
        `The return for handoff ${JSON.stringify(handoff.id)} cites ${JSON.stringify(raw.label)}, ` +
          `which that handoff never bound. It bound ${nameList(handoff.labels())}. ${elsewhere}`,
        {
          handoffId: handoff.id,
          child: handoff.child,
          label: raw.label,
          bound: handoff.labels(),
          alsoBoundIn: hits,
        },
      );
    }

    const entry = ledger.get(binding.ref);
    if (!entry) {
      throw new HandoffError(
        'content-changed',
        `The citation ${JSON.stringify(raw.label)} resolves to ref ${JSON.stringify(binding.ref)}, ` +
          `which has since been removed from the ledger. There is nothing left to check the quote ` +
          `or the span against, and accepting the citation unverified would carry the child's ` +
          `confidence forward with no document behind it. Re-run the delegation against the ` +
          `current ledger.`,
        { handoffId: handoff.id, child: handoff.child, label: raw.label, ref: binding.ref, reason: 'removed' },
      );
    }
    if (entry.digest !== binding.digest) {
      // This is index rebinding caught in the act. The ref is still valid and
      // still names a real document, so every naive check passes and the
      // citation reads as ordinary. Only the snapshot digest knows that the
      // words the child read are gone.
      throw new HandoffError(
        'content-changed',
        `The citation ${JSON.stringify(raw.label)} resolves to ref ${JSON.stringify(binding.ref)}, ` +
          `whose content changed after the handoff went out (sent ${shortDigest(binding.digest)}, ` +
          `ledger now holds ${shortDigest(entry.digest)}). The ref is still valid and still names a ` +
          `real document, which is exactly why this has to fail loudly: attributing the child's ` +
          `words to the new content would produce a citation that looks correct to every reader. ` +
          `Re-run the delegation against the current content, or keep the old revision addressable ` +
          `under its own ref.`,
        {
          handoffId: handoff.id,
          child: handoff.child,
          label: raw.label,
          ref: binding.ref,
          sentDigest: binding.digest,
          currentDigest: entry.digest,
          reason: 'rewritten',
        },
      );
    }

    const resolved: {
      ref: string;
      digest: string;
      child: string;
      handoffId: string;
      childLabel: string;
      span?: readonly [number, number];
      quote?: string;
      note?: string;
      quoteOccurrences?: number;
    } = {
      ref: binding.ref,
      digest: binding.digest,
      child: handoff.child,
      handoffId: handoff.id,
      childLabel: raw.label,
    };

    if (raw.span) {
      const [start, end] = raw.span;
      // Bounds come from the binding snapshot rather than the live entry. They
      // are equal here because the digest already matched, and using the
      // snapshot keeps the rule the same one the child was held to.
      if (start < 0 || end > binding.length || start > end) {
        throw new HandoffError(
          'span-out-of-range',
          `The citation ${JSON.stringify(raw.label)} claims span [${start}, ${end}] in ref ` +
            `${JSON.stringify(binding.ref)}, which is ${binding.length} code units long. A span ` +
            `outside the document is a locator the child produced without looking, and the text ` +
            `it claims to point at does not exist. Ask the child for a quote instead of an offset ` +
            `if it cannot count reliably.`,
          {
            handoffId: handoff.id,
            child: handoff.child,
            label: raw.label,
            ref: binding.ref,
            span: [start, end],
            length: binding.length,
          },
        );
      }
      if (start === end) {
        throw new HandoffError(
          'span-out-of-range',
          `The citation ${JSON.stringify(raw.label)} claims the empty span [${start}, ${end}] in ` +
            `ref ${JSON.stringify(binding.ref)}. An empty span names a position but quotes no ` +
            `text, so there is nothing to verify and nothing to show a reviewer. Cite the passage ` +
            `itself, or cite the document with no span at all.`,
          {
            handoffId: handoff.id,
            child: handoff.child,
            label: raw.label,
            ref: binding.ref,
            span: [start, end],
          },
        );
      }
      resolved.span = [start, end] as const;
    }

    if (raw.quote !== undefined) {
      quoteBytes += Buffer.byteLength(raw.quote, 'utf8');
      if (quoteBytes > ctx.maxQuoteBytes) {
        throw new HandoffError(
          'return-too-large',
          `The return from ${JSON.stringify(handoff.child)} carries more than ` +
            `${ctx.maxQuoteBytes} bytes of quoted text (${quoteBytes} so far). A child that quotes ` +
            `most of what it was given has copied its context back up rather than summarizing it, ` +
            `which defeats the point of delegating. Raise maxReturnQuoteBytes if the volume is ` +
            `genuinely warranted.`,
          {
            handoffId: handoff.id,
            child: handoff.child,
            quoteBytes,
            limit: ctx.maxQuoteBytes,
          },
        );
      }

      if (resolved.span) {
        const [start, end] = resolved.span;
        const actual = entry.content.slice(start, end);
        if (actual !== raw.quote) {
          throw new HandoffError(
            'quote-not-found',
            `The citation ${JSON.stringify(raw.label)} quotes text that is not at span ` +
              `[${start}, ${end}] of ref ${JSON.stringify(binding.ref)}. The document holds ` +
              `${JSON.stringify(truncate(actual))} there and the child claimed ` +
              `${JSON.stringify(truncate(raw.quote))}. Trusting the quote and discarding the span, ` +
              `or the reverse, would be a coin flip over which half of the citation is the lie.`,
            {
              handoffId: handoff.id,
              child: handoff.child,
              label: raw.label,
              ref: binding.ref,
              span: [start, end],
              expected: raw.quote,
              actual,
            },
          );
        }
      } else {
        const occurrences = countOccurrences(entry.content, raw.quote);
        if (occurrences === 0) {
          // The strongest signal available that a citation is aliased: the child
          // is quoting some document, just not this one.
          throw new HandoffError(
            'quote-not-found',
            `The citation ${JSON.stringify(raw.label)} quotes ` +
              `${JSON.stringify(truncate(raw.quote))}, which does not occur anywhere in ref ` +
              `${JSON.stringify(binding.ref)}. Either the child paraphrased and presented it as a ` +
              `quote, or it is quoting a different document than the one this label names. Both ` +
              `produce an attribution that reads as sourced when it is not.`,
            {
              handoffId: handoff.id,
              child: handoff.child,
              label: raw.label,
              ref: binding.ref,
              quote: raw.quote,
            },
          );
        }
        resolved.quoteOccurrences = occurrences;
        // Pinning a span only when the quote is unique. Taking the first match
        // of a phrase that appears four times would hand a reviewer an exact
        // looking offset that is right one time in four.
        if (occurrences === 1) {
          const start = entry.content.indexOf(raw.quote);
          resolved.span = [start, start + raw.quote.length] as const;
        }
      }
      resolved.quote = raw.quote;
    }

    if (raw.note !== undefined) resolved.note = raw.note;
    return Object.freeze(resolved);
  });

  return envelope.summary === undefined
    ? { handoffId: handoff.id, child: handoff.child, citations }
    : { handoffId: handoff.id, child: handoff.child, citations, summary: envelope.summary };
}

function countOccurrences(haystack: string, needle: string): number {
  let count = 0;
  let from = 0;
  for (;;) {
    const at = haystack.indexOf(needle, from);
    if (at === -1) return count;
    count += 1;
    // Advancing by one rather than by needle.length so that overlapping
    // occurrences are counted. "aa" occurs twice in "aaa", and undercounting
    // here would let a non-unique quote be pinned to a single span.
    from = at + 1;
  }
}

function truncate(text: string, limit = 60): string {
  return text.length <= limit ? text : `${text.slice(0, limit)}...`;
}

/**
 * Formatted here rather than through nameList so the handoff id, the child and
 * the ref each get their own quoting. Wrapping the whole phrase in one pair of
 * quotes reads as though the id were literally that sentence.
 */
function describeHits(hits: readonly AliasHit[], limit = 3): string {
  const shown = hits
    .slice(0, limit)
    .map(
      (h) =>
        `handoff ${JSON.stringify(h.handoffId)} (child ${JSON.stringify(h.child)}, ref ` +
        `${JSON.stringify(h.ref)})`,
    )
    .join(', ');
  return hits.length <= limit ? shown : `${shown} and ${hits.length - limit} more`;
}
