import type { Handoff, HandoffPayload } from './handoff.js';
import type { RawCitation, ReturnEnvelope } from './receive.js';
import { HandoffError, describe } from './errors.js';

/**
 * Adapter for the Anthropic Messages API with citations enabled.
 *
 * Down: a handoff payload becomes `document` content blocks, one per label, in
 * payload order, with the label as the title.
 *
 * Up: the `char_location` citations on the reply's text blocks become a
 * ReturnEnvelope that `HandoffSession.receive()` checks like any other return.
 * The API names a cited document by `document_index`, its position among the
 * document blocks of that one request. That index is a child local label in
 * exactly the sense this library cares about, so it is translated through the
 * handoff that built the request and through nothing else.
 */

/** A plain text `document` content block as the Messages API accepts it. */
export interface AnthropicDocumentBlock {
  readonly type: 'document';
  readonly source: { readonly type: 'text'; readonly media_type: 'text/plain'; readonly data: string };
  readonly title: string;
  readonly citations: { readonly enabled: true };
}

export interface AnthropicReturnOptions {
  /**
   * Index of the handoff's first document among all document blocks in the
   * request. 0 unless the request carried other documents ahead of them.
   */
  firstDocumentIndex?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function malformed(message: string, details: Record<string, unknown> = {}): HandoffError {
  return new HandoffError('malformed-return', message, details);
}

/** Builds the document blocks to put in the child's user message. */
export function toAnthropicDocuments(payload: HandoffPayload): AnthropicDocumentBlock[] {
  return payload.documents.map((doc) => ({
    type: 'document',
    source: { type: 'text', media_type: 'text/plain', data: doc.content },
    title: doc.label,
    citations: { enabled: true },
  }));
}

/**
 * Reads a Messages API reply (the message object, or its `content` array) into
 * a ReturnEnvelope for `handoff`. Pass the result to `session.receive()`.
 *
 * Refuses rather than guesses: an index outside the handoff, a title that is
 * not the label at that index, and any citation type other than
 * `char_location` all throw `malformed-return`. Character offsets are not
 * forwarded as spans, because the API's offsets are not guaranteed to be the
 * UTF-16 offsets this library verifies; the quoted text is forwarded and
 * `receive()` checks it against the document.
 */
export function envelopeFromAnthropic(
  handoff: Handoff,
  reply: unknown,
  options: AnthropicReturnOptions = {},
): ReturnEnvelope {
  const first = options.firstDocumentIndex ?? 0;
  if (!Number.isInteger(first) || first < 0) {
    throw new HandoffError(
      'invalid-argument',
      `firstDocumentIndex must be a non-negative integer, and it was ${describe(first)}.`,
      { received: first },
    );
  }
  const content = Array.isArray(reply) ? reply : isRecord(reply) ? reply.content : undefined;
  if (!Array.isArray(content)) {
    throw malformed(
      `Expected a Messages API reply with a content array, or the content array itself, and got ${describe(reply)}.`,
    );
  }
  const docs = handoff.payload.documents;
  const citations: RawCitation[] = [];
  let summary = '';
  for (const block of content) {
    if (!isRecord(block) || block.type !== 'text') continue;
    if (typeof block.text === 'string') summary += block.text;
    if (block.citations === undefined || block.citations === null) continue;
    if (!Array.isArray(block.citations)) {
      throw malformed(`A text block's citations field must be an array, and it was ${describe(block.citations)}.`);
    }
    for (const c of block.citations) {
      if (!isRecord(c) || c.type !== 'char_location') {
        throw malformed(
          `Only char_location citations (plain text documents) can be resolved against a handoff, ` +
            `and this reply carries ${describe(isRecord(c) ? c.type : c)}. Dropping it would make the ` +
            `return look complete when it is not.`,
          { handoffId: handoff.id },
        );
      }
      const index = c.document_index;
      if (typeof index !== 'number' || !Number.isInteger(index)) {
        throw malformed(`A citation's document_index must be an integer, and it was ${describe(index)}.`, {
          handoffId: handoff.id,
        });
      }
      const doc = docs[index - first];
      if (index < first || doc === undefined) {
        throw malformed(
          `The reply cites document_index ${index}, and handoff "${handoff.id}" sent ${docs.length} ` +
            `document(s) at index ${first} to ${first + docs.length - 1}. That index does not name ` +
            `anything this handoff sent, so it is not resolved against anything else.`,
          { handoffId: handoff.id, documentIndex: index, documentCount: docs.length },
        );
      }
      if (typeof c.document_title === 'string' && c.document_title !== doc.label) {
        throw malformed(
          `The reply cites document_index ${index} with title "${c.document_title}", and handoff ` +
            `"${handoff.id}" sent "${doc.label}" at that index. The reply was most likely produced from ` +
            `a different request than this handoff's.`,
          { handoffId: handoff.id, documentIndex: index, expected: doc.label, received: c.document_title },
        );
      }
      if (typeof c.cited_text !== 'string') {
        throw malformed(`A citation's cited_text must be a string, and it was ${describe(c.cited_text)}.`, {
          handoffId: handoff.id,
        });
      }
      citations.push({ label: doc.label, quote: c.cited_text });
    }
  }
  return summary === ''
    ? { handoffId: handoff.id, citations }
    : { handoffId: handoff.id, citations, summary };
}
