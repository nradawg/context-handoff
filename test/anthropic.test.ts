import { describe, expect, it } from 'vitest';
import {
  ContextLedger,
  HandoffSession,
  envelopeFromAnthropic,
  mergeReturns,
  toAnthropicDocuments,
} from '../src/index.js';
import { expectRefusal } from './helpers.js';

const THETA = 'Theta policy. Refunds are issued within 30 days.';
const IOTA = 'Iota memo. Refunds are issued within 14 days for digital goods.';

function setup() {
  const ledger = new ContextLedger();
  ledger.add('kb/alpha', 'Alpha. Unrelated first parent document.');
  ledger.add('kb/theta', THETA);
  ledger.add('kb/iota', IOTA);
  const session = new HandoffSession(ledger, { sessionId: 'test' });
  const handoff = session.open({ child: 'reader', refs: ['kb/theta', 'kb/iota'] });
  return { ledger, session, handoff };
}

function cite(index: number, text: string, title?: string) {
  return {
    type: 'char_location',
    cited_text: text,
    document_index: index,
    document_title: title ?? `doc_${index + 1}`,
    start_char_index: 0,
    end_char_index: text.length,
  };
}

function reply(...citations: unknown[]) {
  return {
    id: 'msg_1',
    type: 'message',
    role: 'assistant',
    content: [
      { type: 'text', text: 'The refund window differs. ' },
      { type: 'text', text: 'Digital goods get 14 days.', citations },
    ],
    stop_reason: 'end_turn',
  };
}

describe('toAnthropicDocuments', () => {
  it('emits one plain text document block per label, in payload order', () => {
    const { handoff } = setup();
    expect(toAnthropicDocuments(handoff.payload)).toEqual([
      { type: 'document', source: { type: 'text', media_type: 'text/plain', data: THETA }, title: 'doc_1', citations: { enabled: true } },
      { type: 'document', source: { type: 'text', media_type: 'text/plain', data: IOTA }, title: 'doc_2', citations: { enabled: true } },
    ]);
  });

  it('never shows the child a parent ref', () => {
    const { handoff } = setup();
    expect(JSON.stringify(toAnthropicDocuments(handoff.payload))).not.toContain('kb/');
  });
});

describe('envelopeFromAnthropic', () => {
  it('resolves document_index through the handoff, not the parent ledger order', () => {
    const { session, handoff } = setup();
    const envelope = envelopeFromAnthropic(handoff, reply(cite(1, 'Refunds are issued within 14 days')));
    const resolved = session.receive(envelope);
    // Index 1 in the parent's own list is kb/theta. The child meant kb/iota.
    expect(resolved.citations[0]?.ref).toBe('kb/iota');
    expect(resolved.citations[0]?.quote).toBe('Refunds are issued within 14 days');
    expect(resolved.summary).toBe('The refund window differs. Digital goods get 14 days.');
    expect(mergeReturns([resolved])[0]?.ref).toBe('kb/iota');
  });

  it('accepts the bare content array and a reply with no citations', () => {
    const { handoff } = setup();
    const envelope = envelopeFromAnthropic(handoff, [{ type: 'text', text: 'Nothing relevant.' }]);
    expect(envelope).toEqual({ handoffId: handoff.id, citations: [], summary: 'Nothing relevant.' });
  });

  it('ignores non text blocks such as tool_use and thinking', () => {
    const { handoff } = setup();
    const envelope = envelopeFromAnthropic(handoff, [
      { type: 'thinking', thinking: 'hm' },
      { type: 'tool_use', id: 'toolu_1', name: 'x', input: {} },
      { type: 'text', text: 'ok', citations: [cite(0, 'Theta policy.')] },
    ]);
    expect(envelope.citations).toEqual([{ label: 'doc_1', quote: 'Theta policy.' }]);
  });

  it('honours firstDocumentIndex when other documents precede the handoff', () => {
    const { session, handoff } = setup();
    const envelope = envelopeFromAnthropic(handoff, reply(cite(3, 'Iota memo.', 'doc_2')), { firstDocumentIndex: 2 });
    expect(session.receive(envelope).citations[0]?.ref).toBe('kb/iota');
    const again = setup();
    expectRefusal(
      () => envelopeFromAnthropic(again.handoff, reply(cite(1, 'x', 'other')), { firstDocumentIndex: 2 }),
      'malformed-return',
    );
  });

  it('refuses an index the handoff never sent', () => {
    const { handoff } = setup();
    const err = expectRefusal(() => envelopeFromAnthropic(handoff, reply(cite(2, 'Alpha.'))), 'malformed-return');
    expect(err.message).toContain('document_index 2');
  });

  it('refuses a title that is not the label at that index', () => {
    const { handoff } = setup();
    expectRefusal(() => envelopeFromAnthropic(handoff, reply(cite(0, 'Theta policy.', 'doc_2'))), 'malformed-return');
  });

  it('refuses citation types it cannot verify instead of dropping them', () => {
    const { handoff } = setup();
    expectRefusal(
      () => envelopeFromAnthropic(handoff, reply({ type: 'page_location', document_index: 0, cited_text: 'x' })),
      'malformed-return',
    );
  });

  it('refuses malformed replies and options', () => {
    const { handoff } = setup();
    expectRefusal(() => envelopeFromAnthropic(handoff, 'text'), 'malformed-return');
    expectRefusal(() => envelopeFromAnthropic(handoff, { content: 'text' }), 'malformed-return');
    expectRefusal(() => envelopeFromAnthropic(handoff, [{ type: 'text', text: 'a', citations: {} }]), 'malformed-return');
    expectRefusal(() => envelopeFromAnthropic(handoff, reply({ ...cite(0, 'x'), document_index: '0' })), 'malformed-return');
    expectRefusal(() => envelopeFromAnthropic(handoff, reply({ ...cite(0, 'x'), cited_text: 5 })), 'malformed-return');
    expectRefusal(() => envelopeFromAnthropic(handoff, [], { firstDocumentIndex: -1 }), 'invalid-argument');
  });

  it('leaves quote checking to receive(): a quote from the wrong document fails', () => {
    const { session, handoff } = setup();
    const envelope = envelopeFromAnthropic(handoff, reply(cite(0, 'Iota memo.')));
    expectRefusal(() => session.receive(envelope), 'quote-not-found');
  });
});
