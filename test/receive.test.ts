import { describe, expect, it } from 'vitest';
import { ContextLedger, HandoffSession, readEnvelope } from '../src/index.js';
import { childReturn, expectRefusal } from './helpers.js';

const TEXT = 'Alpha bravo charlie. Alpha bravo delta. The end.';

function fixture(content = TEXT) {
  const ledger = new ContextLedger();
  ledger.add('kb/only', content);
  const session = new HandoffSession(ledger);
  const handoff = session.open({ child: 'w', refs: ['kb/only'] });
  return { ledger, session, handoff };
}

describe('envelope shape', () => {
  it('refuses a string, because parsing is the caller job', () => {
    const err = expectRefusal(() => readEnvelope('{"handoffId":"x"}'), 'malformed-return');
    expect(err.message).toContain('JSON.parse');
  });

  it('refuses null, arrays and primitives', () => {
    expectRefusal(() => readEnvelope(null), 'malformed-return');
    expectRefusal(() => readEnvelope([]), 'malformed-return');
    expectRefusal(() => readEnvelope(7), 'malformed-return');
    expectRefusal(() => readEnvelope(undefined), 'malformed-return');
  });

  it('refuses a missing or blank handoffId', () => {
    expectRefusal(() => readEnvelope({ citations: [] }), 'malformed-return');
    const err = expectRefusal(() => readEnvelope({ handoffId: '', citations: [] }), 'malformed-return');
    expect(err.message).toContain('doc_1');
  });

  it('refuses a missing citations array but accepts an empty one', () => {
    expectRefusal(() => readEnvelope({ handoffId: 'h' }), 'malformed-return');
    expectRefusal(() => readEnvelope({ handoffId: 'h', citations: {} }), 'malformed-return');
    expect(readEnvelope({ handoffId: 'h', citations: [] }).citations).toEqual([]);
  });

  it('refuses a non-string summary and keeps a string one', () => {
    expectRefusal(
      () => readEnvelope({ handoffId: 'h', citations: [], summary: 3 }),
      'malformed-return',
    );
    expect(readEnvelope({ handoffId: 'h', citations: [], summary: 'ok' }).summary).toBe('ok');
    expect(readEnvelope({ handoffId: 'h', citations: [] }).summary).toBeUndefined();
  });

  it('refuses a citation that is not an object or has no label', () => {
    expectRefusal(() => readEnvelope({ handoffId: 'h', citations: ['doc_1'] }), 'malformed-return');
    expectRefusal(() => readEnvelope({ handoffId: 'h', citations: [null] }), 'malformed-return');
    expectRefusal(() => readEnvelope({ handoffId: 'h', citations: [{}] }), 'malformed-return');
    expectRefusal(
      () => readEnvelope({ handoffId: 'h', citations: [{ label: 2 }] }),
      'malformed-return',
    );
  });

  it('names the offending citation by index', () => {
    const err = expectRefusal(
      () => readEnvelope({ handoffId: 'h', citations: [{ label: 'doc_1' }, { label: '' }] }),
      'malformed-return',
    );
    expect(err.details['index']).toBe(1);
  });

  it('refuses non-string quotes and notes', () => {
    expectRefusal(
      () => readEnvelope({ handoffId: 'h', citations: [{ label: 'd', quote: 5 }] }),
      'malformed-return',
    );
    expectRefusal(
      () => readEnvelope({ handoffId: 'h', citations: [{ label: 'd', note: {} }] }),
      'malformed-return',
    );
  });

  it('refuses an empty quote, which would verify against any document at all', () => {
    const err = expectRefusal(
      () => readEnvelope({ handoffId: 'h', citations: [{ label: 'd', quote: '' }] }),
      'malformed-return',
    );
    expect(err.message).toContain('every document at every offset');
  });

  it('refuses a span that is not two integers', () => {
    const bad = [[1], [1, 2, 3], 'nope', [1, 2.5], [Number.NaN, 4], ['1', '2']];
    for (const span of bad) {
      expectRefusal(
        () => readEnvelope({ handoffId: 'h', citations: [{ label: 'd', span }] }),
        'malformed-return',
      );
    }
  });
});

describe('span checking', () => {
  it('accepts a span inside the document', () => {
    const { session, handoff } = fixture();
    const resolved = session.receive(childReturn(handoff.id, [{ label: 'doc_1', span: [0, 5] }]));
    expect(resolved.citations[0]?.span).toEqual([0, 5]);
  });

  it('refuses a span that runs past the end', () => {
    const { session, handoff } = fixture();
    const err = expectRefusal(
      () => session.receive(childReturn(handoff.id, [{ label: 'doc_1', span: [0, TEXT.length + 1] }])),
      'span-out-of-range',
    );
    expect(err.details['length']).toBe(TEXT.length);
  });

  it('refuses a negative start and a reversed span', () => {
    const { session, handoff } = fixture();
    expectRefusal(
      () => session.receive(childReturn(handoff.id, [{ label: 'doc_1', span: [-1, 4] }])),
      'span-out-of-range',
    );
    const second = fixture();
    expectRefusal(
      () => second.session.receive(childReturn(second.handoff.id, [{ label: 'doc_1', span: [9, 4] }])),
      'span-out-of-range',
    );
  });

  it('refuses an empty span, which quotes nothing and cannot be checked', () => {
    const { session, handoff } = fixture();
    const err = expectRefusal(
      () => session.receive(childReturn(handoff.id, [{ label: 'doc_1', span: [3, 3] }])),
      'span-out-of-range',
    );
    expect(err.message).toContain('names a position but quotes no text');
  });

  it('accepts a span that ends exactly at the last code unit', () => {
    const { session, handoff } = fixture();
    const resolved = session.receive(
      childReturn(handoff.id, [{ label: 'doc_1', span: [TEXT.length - 4, TEXT.length] }]),
    );
    expect(resolved.citations[0]?.span).toEqual([TEXT.length - 4, TEXT.length]);
  });
});

describe('quote checking', () => {
  it('refuses a quote that disagrees with the span it was given', () => {
    const { session, handoff } = fixture();
    const err = expectRefusal(
      () =>
        session.receive(
          childReturn(handoff.id, [{ label: 'doc_1', span: [0, 5], quote: 'Bravo' }]),
        ),
      'quote-not-found',
    );
    expect(err.details['actual']).toBe('Alpha');
    expect(err.details['expected']).toBe('Bravo');
  });

  it('accepts a quote that matches its span exactly', () => {
    const { session, handoff } = fixture();
    const resolved = session.receive(
      childReturn(handoff.id, [{ label: 'doc_1', span: [0, 5], quote: 'Alpha' }]),
    );
    expect(resolved.citations[0]?.quote).toBe('Alpha');
    expect(resolved.citations[0]?.quoteOccurrences).toBeUndefined();
  });

  it('pins a span when a quote without one occurs exactly once', () => {
    const { session, handoff } = fixture();
    const resolved = session.receive(childReturn(handoff.id, [{ label: 'doc_1', quote: 'charlie' }]));
    expect(resolved.citations[0]?.quoteOccurrences).toBe(1);
    expect(resolved.citations[0]?.span).toEqual([TEXT.indexOf('charlie'), TEXT.indexOf('charlie') + 7]);
  });

  it('refuses to guess a span when the quote occurs more than once', () => {
    const { session, handoff } = fixture();
    const resolved = session.receive(
      childReturn(handoff.id, [{ label: 'doc_1', quote: 'Alpha bravo' }]),
    );
    expect(resolved.citations[0]?.quoteOccurrences).toBe(2);
    expect(resolved.citations[0]?.span).toBeUndefined();
  });

  it('counts overlapping occurrences', () => {
    const { session, handoff } = fixture('aaa');
    const resolved = session.receive(childReturn(handoff.id, [{ label: 'doc_1', quote: 'aa' }]));
    expect(resolved.citations[0]?.quoteOccurrences).toBe(2);
    expect(resolved.citations[0]?.span).toBeUndefined();
  });

  it('refuses a quote that does not occur at all', () => {
    const { session, handoff } = fixture();
    expectRefusal(
      () => session.receive(childReturn(handoff.id, [{ label: 'doc_1', quote: 'echo foxtrot' }])),
      'quote-not-found',
    );
  });

  it('truncates a very long quote in the error message', () => {
    const { session, handoff } = fixture();
    const long = 'z'.repeat(400);
    const err = expectRefusal(
      () => session.receive(childReturn(handoff.id, [{ label: 'doc_1', quote: long }])),
      'quote-not-found',
    );
    expect(err.message).toContain('...');
    expect(err.message.length).toBeLessThan(800);
    expect(err.details['quote']).toBe(long);
  });
});

describe('return budgets', () => {
  it('refuses more citations than the limit rather than keeping a prefix', () => {
    const ledger = new ContextLedger();
    ledger.add('kb/only', TEXT);
    const session = new HandoffSession(ledger, { maxReturnCitations: 2 });
    const handoff = session.open({ child: 'w', refs: ['kb/only'] });
    const err = expectRefusal(
      () =>
        session.receive(
          childReturn(handoff.id, [
            { label: 'doc_1' },
            { label: 'doc_1' },
            { label: 'doc_1' },
          ]),
        ),
      'return-too-large',
    );
    expect(err.details['count']).toBe(3);
  });

  it('refuses a child that quotes back more than the quote budget', () => {
    const ledger = new ContextLedger();
    ledger.add('kb/only', TEXT);
    const session = new HandoffSession(ledger, { maxReturnQuoteBytes: 10 });
    const handoff = session.open({ child: 'w', refs: ['kb/only'] });
    const err = expectRefusal(
      () =>
        session.receive(
          childReturn(handoff.id, [{ label: 'doc_1', quote: 'Alpha bravo charlie' }]),
        ),
      'return-too-large',
    );
    expect(err.details['limit']).toBe(10);
  });

  it('sums quote bytes across citations rather than checking each alone', () => {
    const ledger = new ContextLedger();
    ledger.add('kb/only', TEXT);
    const session = new HandoffSession(ledger, { maxReturnQuoteBytes: 12 });
    const handoff = session.open({ child: 'w', refs: ['kb/only'] });
    expectRefusal(
      () =>
        session.receive(
          childReturn(handoff.id, [
            { label: 'doc_1', quote: 'charlie' },
            { label: 'doc_1', quote: 'delta' },
            { label: 'doc_1', quote: 'The end.' },
          ]),
        ),
      'return-too-large',
    );
  });
});

describe('resolved shape', () => {
  it('carries the parent ref, the digest and the provenance of the claim', () => {
    const { ledger, session, handoff } = fixture();
    const resolved = session.receive(
      childReturn(handoff.id, [{ label: 'doc_1', note: 'looks relevant' }], {
        summary: 'one hit',
      }),
    );
    expect(resolved.child).toBe('w');
    expect(resolved.handoffId).toBe(handoff.id);
    expect(resolved.summary).toBe('one hit');
    const citation = resolved.citations[0];
    expect(citation?.ref).toBe('kb/only');
    expect(citation?.digest).toBe(ledger.get('kb/only')?.digest);
    expect(citation?.childLabel).toBe('doc_1');
    expect(citation?.note).toBe('looks relevant');
  });

  it('freezes resolved citations', () => {
    const { session, handoff } = fixture();
    const resolved = session.receive(childReturn(handoff.id, [{ label: 'doc_1' }]));
    expect(() => {
      (resolved.citations[0] as unknown as { ref: string }).ref = 'kb/other';
    }).toThrow();
  });

  it('ignores unknown extra fields the child invented', () => {
    const { session, handoff } = fixture();
    const resolved = session.receive(
      childReturn(handoff.id, [{ label: 'doc_1', confidence: 0.98, page: 12 }]),
    );
    expect(Object.keys(resolved.citations[0] ?? {})).toEqual([
      'ref',
      'digest',
      'child',
      'handoffId',
      'childLabel',
    ]);
  });
});
