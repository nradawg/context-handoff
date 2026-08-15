import { HandoffError, describe, shortDigest } from './errors.js';
import type { ResolvedCitation, ResolvedReturn } from './receive.js';

/** One child's claim about one parent document. */
export interface Attribution {
  readonly child: string;
  readonly handoffId: string;
  /** What the child called it. Present for debugging and never used as a key. */
  readonly childLabel: string;
  readonly span?: readonly [number, number];
  readonly quote?: string;
  readonly note?: string;
}

export interface MergedCitation {
  /** The parent's identifier. This is what the merge is keyed on. */
  readonly ref: string;
  readonly digest: string;
  /**
   * Distinct children that cited this document, sorted. Downstream corroboration
   * counting should use this rather than `attributions.length`, because one
   * child citing the same document three times is one witness, not three.
   */
  readonly children: readonly string[];
  readonly attributions: readonly Attribution[];
  /** Every distinct span any child pinned, in document order. */
  readonly spans: readonly (readonly [number, number])[];
}

/**
 * Fan-in. Merges the resolved returns of several children into one citation list.
 *
 * WHY the key is `ref` and never `childLabel`: two children given different
 * documents both call their first one doc_1. A merge keyed on the label folds
 * those into a single citation whose text comes from one document and whose
 * attribution comes from another, and because both documents exist and both
 * labels were valid, nothing downstream can tell. Keying on the parent ref makes
 * the collision structurally impossible rather than merely unlikely.
 *
 * The inputs must already be resolved, which is the other half of the guarantee:
 * a ResolvedCitation can only be produced by a session that owned the binding
 * table, so there is no path where an unverified label reaches this function.
 */
export function mergeReturns(returns: readonly ResolvedReturn[]): MergedCitation[] {
  if (!Array.isArray(returns)) {
    throw new HandoffError(
      'invalid-argument',
      `mergeReturns takes an array of resolved returns, and it was given ${describe(returns)}. ` +
        `Collect the results of session.receive() and pass them together, since the checks here ` +
        `are about how the returns relate to each other.`,
      { received: returns },
    );
  }

  const seenHandoffs = new Map<string, string>();
  for (const ret of returns) {
    const previousChild = seenHandoffs.get(ret.handoffId);
    if (previousChild !== undefined) {
      throw new HandoffError(
        'duplicate-return',
        `Handoff ${JSON.stringify(ret.handoffId)} appears twice in this merge (from ` +
          `${JSON.stringify(previousChild)} and ${JSON.stringify(ret.child)}). One delegation ` +
          `produces one return, so a repeat means the same result was collected twice, and every ` +
          `document it cites would be counted as having twice the support it has. Deduplicate the ` +
          `returns before merging.`,
        { handoffId: ret.handoffId, children: [previousChild, ret.child] },
      );
    }
    seenHandoffs.set(ret.handoffId, ret.child);
  }

  interface Group {
    ref: string;
    digest: string;
    attributions: Attribution[];
    children: Set<string>;
    seen: Set<string>;
  }

  // Insertion ordered so the output is deterministic and reads in the order the
  // work came back, which is what a human reviewing the merge expects.
  const groups = new Map<string, Group>();

  for (const ret of returns) {
    for (const citation of ret.citations) {
      const group = groups.get(citation.ref);
      if (!group) {
        groups.set(citation.ref, {
          ref: citation.ref,
          digest: citation.digest,
          attributions: [toAttribution(citation)],
          children: new Set([citation.child]),
          seen: new Set([fingerprint(citation)]),
        });
        continue;
      }
      if (group.digest !== citation.digest) {
        // Both children resolved to the same parent ref, but they were shown
        // different text under it. Merging them would build one citation out of
        // two documents, which is the fan-in form of the same aliasing bug.
        const firstChild = group.attributions[0]?.child ?? '(unknown)';
        throw new HandoffError(
          'divergent-content',
          `Two children cited ref ${JSON.stringify(citation.ref)} but were shown different ` +
            `content under it: ${JSON.stringify(firstChild)} read ` +
            `${shortDigest(group.digest)} and ${JSON.stringify(citation.child)} read ` +
            `${shortDigest(citation.digest)}. Merging them would produce one citation backed by ` +
            `two different documents, and the resulting quote and attribution would disagree ` +
            `without anything in the output showing it. The ledger was edited between the two ` +
            `delegations, so re-run whichever child read the stale copy.`,
          {
            ref: citation.ref,
            digests: [group.digest, citation.digest],
            children: [firstChild, citation.child],
          },
        );
      }
      const print = fingerprint(citation);
      // An identical claim repeated inside one handoff is noise from the child,
      // not a second reading. Claims from different handoffs are kept even when
      // identical, because those really are separate readings.
      if (group.seen.has(print)) continue;
      group.seen.add(print);
      group.attributions.push(toAttribution(citation));
      group.children.add(citation.child);
    }
  }

  return [...groups.values()].map((group) =>
    Object.freeze({
      ref: group.ref,
      digest: group.digest,
      children: Object.freeze([...group.children].sort()),
      attributions: Object.freeze(group.attributions),
      spans: Object.freeze(collectSpans(group.attributions)),
    }),
  );
}

function toAttribution(citation: ResolvedCitation): Attribution {
  const attribution: {
    child: string;
    handoffId: string;
    childLabel: string;
    span?: readonly [number, number];
    quote?: string;
    note?: string;
  } = {
    child: citation.child,
    handoffId: citation.handoffId,
    childLabel: citation.childLabel,
  };
  if (citation.span) attribution.span = citation.span;
  if (citation.quote !== undefined) attribution.quote = citation.quote;
  if (citation.note !== undefined) attribution.note = citation.note;
  return Object.freeze(attribution);
}

/**
 * Identity of a claim for deduplication. The handoff id is part of it so that
 * the same sentence from two different delegations stays two claims.
 */
function fingerprint(citation: ResolvedCitation): string {
  return JSON.stringify([
    citation.handoffId,
    citation.span ?? null,
    citation.quote ?? null,
    citation.note ?? null,
  ]);
}

function collectSpans(attributions: readonly Attribution[]): (readonly [number, number])[] {
  const spans = new Map<string, readonly [number, number]>();
  for (const a of attributions) {
    if (a.span) spans.set(`${a.span[0]}:${a.span[1]}`, a.span);
  }
  return [...spans.values()].sort((x, y) => x[0] - y[0] || x[1] - y[1]);
}

/**
 * Convenience view for callers that only need to know which documents survived
 * the merge, for example to decide what to keep in the parent's own context.
 */
export function citedRefs(merged: readonly MergedCitation[]): string[] {
  return merged.map((m) => m.ref);
}

/**
 * Names every document in `expected` that no child cited. Useful when a parent
 * wants to notice that it paid to send a document down and got nothing back
 * about it, which usually means the delegation prompt was wrong.
 */
export function uncitedRefs(
  expected: readonly string[],
  merged: readonly MergedCitation[],
): string[] {
  const cited = new Set(merged.map((m) => m.ref));
  return expected.filter((ref) => !cited.has(ref));
}
