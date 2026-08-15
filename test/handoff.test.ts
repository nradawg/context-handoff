import { describe, expect, it } from 'vitest';
import { ContextLedger, HandoffSession } from '../src/index.js';
import { childReturn, expectRefusal } from './helpers.js';

function ledgerOf(...pairs: [string, string][]): ContextLedger {
  const ledger = new ContextLedger();
  for (const [ref, content] of pairs) ledger.add(ref, content);
  return ledger;
}

const basic = (): ContextLedger =>
  ledgerOf(
    ['kb/one', 'The first document mentions turbines.'],
    ['kb/two', 'The second document mentions rotors.'],
    ['kb/three', 'The third document mentions blades.'],
  );

describe('opening a handoff', () => {
  it('labels documents in request order starting at one', () => {
    const session = new HandoffSession(basic());
    const handoff = session.open({ child: 'w', refs: ['kb/three', 'kb/one'] });
    expect(handoff.labels()).toEqual(['doc_1', 'doc_2']);
    expect(handoff.refs()).toEqual(['kb/three', 'kb/one']);
    expect(handoff.labelFor('kb/one')).toBe('doc_2');
    expect(handoff.bindingFor('doc_1')?.ref).toBe('kb/three');
    expect(handoff.bindingFor('doc_9')).toBeUndefined();
  });

  it('honours a custom label prefix', () => {
    const session = new HandoffSession(basic());
    const handoff = session.open({ child: 'w', refs: ['kb/one'], labelPrefix: 'src' });
    expect(handoff.labels()).toEqual(['src_1']);
  });

  it('snapshots content so a later ledger edit cannot change what was sent', () => {
    const ledger = basic();
    const session = new HandoffSession(ledger);
    const handoff = session.open({ child: 'w', refs: ['kb/one'] });
    ledger.replace('kb/one', 'Completely different text.');
    expect(handoff.payload.documents[0]?.content).toBe('The first document mentions turbines.');
  });

  it('refuses the same ref twice in one handoff', () => {
    const session = new HandoffSession(basic());
    const err = expectRefusal(
      () => session.open({ child: 'w', refs: ['kb/one', 'kb/two', 'kb/one'] }),
      'duplicate-ref',
    );
    expect(err.message).toContain('two independent sources');
  });

  it('refuses a ref the ledger does not hold', () => {
    const session = new HandoffSession(basic());
    expectRefusal(() => session.open({ child: 'w', refs: ['kb/nope'] }), 'unknown-ref');
  });

  it('refuses a blank child id', () => {
    const session = new HandoffSession(basic());
    expectRefusal(() => session.open({ child: '', refs: [] }), 'invalid-argument');
  });

  it('refuses refs that are not an array', () => {
    const session = new HandoffSession(basic());
    expectRefusal(
      () => session.open({ child: 'w', refs: 'kb/one' as unknown as string[] }),
      'invalid-argument',
    );
  });

  it('allows an empty handoff, and then refuses every citation it returns', () => {
    const session = new HandoffSession(basic());
    const handoff = session.open({ child: 'w', refs: [] });
    expect(handoff.documentCount).toBe(0);
    expectRefusal(
      () => session.receive(childReturn(handoff.id, [{ label: 'doc_1' }])),
      'unbound-label',
    );
  });
});

describe('handoff budgets', () => {
  it('refuses a payload over the byte budget rather than dropping the tail', () => {
    const session = new HandoffSession(basic(), { maxHandoffBytes: 50 });
    const err = expectRefusal(
      () => session.open({ child: 'w', refs: ['kb/one', 'kb/two'] }),
      'handoff-too-large',
    );
    expect(err.details['limit']).toBe(50);
    expect(err.details['overBy']).toBe((err.details['bytes'] as number) - 50);
    expect(err.details['refs']).toEqual(['kb/one', 'kb/two']);
  });

  it('lets a single request raise the budget', () => {
    const session = new HandoffSession(basic(), { maxHandoffBytes: 50 });
    const handoff = session.open({ child: 'w', refs: ['kb/one', 'kb/two'], maxBytes: 5_000 });
    expect(handoff.documentCount).toBe(2);
    expect(handoff.payloadBytes).toBeGreaterThan(50);
  });

  it('refuses a payload over the document count limit', () => {
    const session = new HandoffSession(basic(), { maxHandoffDocuments: 2 });
    const err = expectRefusal(
      () => session.open({ child: 'w', refs: ['kb/one', 'kb/two', 'kb/three'] }),
      'handoff-too-large',
    );
    expect(err.details['requested']).toBe(3);
  });

  it('refuses a non-integer per-request budget instead of disabling the check', () => {
    const session = new HandoffSession(basic());
    expectRefusal(
      () => session.open({ child: 'w', refs: ['kb/one'], maxBytes: Number.NaN }),
      'invalid-argument',
    );
    expectRefusal(
      () => session.open({ child: 'w', refs: ['kb/one'], maxBytes: 12.5 }),
      'invalid-argument',
    );
  });

  it('refuses a session budget that is not a non-negative integer', () => {
    expectRefusal(
      () => new HandoffSession(basic(), { maxReturnCitations: Number.NaN }),
      'invalid-argument',
    );
    expectRefusal(
      () => new HandoffSession(basic(), { maxHandoffBytes: -1 }),
      'invalid-argument',
    );
    expectRefusal(
      () => new HandoffSession(basic(), { labelPrefix: '' }),
      'invalid-argument',
    );
  });

  it('counts label bytes as well as content bytes', () => {
    const ledger = ledgerOf(['kb/one', 'abc']);
    const session = new HandoffSession(ledger);
    const handoff = session.open({ child: 'w', refs: ['kb/one'] });
    expect(handoff.payloadBytes).toBe(3 + 'doc_1'.length);
  });
});

describe('handoff lifecycle', () => {
  it('moves from open to received', () => {
    const session = new HandoffSession(basic());
    const handoff = session.open({ child: 'w', refs: ['kb/one'] });
    expect(session.statusOf(handoff.id)).toBe('open');
    expect(session.openHandoffIds()).toEqual([handoff.id]);
    session.receive(childReturn(handoff.id, []));
    expect(session.statusOf(handoff.id)).toBe('received');
    expect(session.openHandoffIds()).toEqual([]);
  });

  it('abandons a handoff and then refuses its late return', () => {
    const session = new HandoffSession(basic());
    const handoff = session.open({ child: 'w', refs: ['kb/one'] });
    session.abandon(handoff.id, 'the worker timed out');
    expect(session.statusOf(handoff.id)).toBe('abandoned');

    const err = expectRefusal(
      () => session.receive(childReturn(handoff.id, [{ label: 'doc_1' }])),
      'handoff-closed',
    );
    expect(err.message).toContain('the worker timed out');
  });

  it('refuses to abandon an unknown handoff', () => {
    const session = new HandoffSession(basic());
    expectRefusal(() => session.abandon('ho_9_deadbeef', 'gone'), 'unknown-handoff');
  });

  it('refuses to abandon the same handoff twice', () => {
    const session = new HandoffSession(basic());
    const handoff = session.open({ child: 'w', refs: ['kb/one'] });
    session.abandon(handoff.id, 'first');
    expectRefusal(() => session.abandon(handoff.id, 'second'), 'handoff-closed');
  });

  it('refuses to abandon a handoff that already came back', () => {
    const session = new HandoffSession(basic());
    const handoff = session.open({ child: 'w', refs: ['kb/one'] });
    session.receive(childReturn(handoff.id, []));
    expectRefusal(() => session.abandon(handoff.id, 'too late'), 'handoff-closed');
  });

  it('refuses a blank abandon reason', () => {
    const session = new HandoffSession(basic());
    const handoff = session.open({ child: 'w', refs: ['kb/one'] });
    expectRefusal(() => session.abandon(handoff.id, ''), 'invalid-argument');
  });

  it('reports no status for an id it never issued', () => {
    const session = new HandoffSession(basic());
    expect(session.statusOf('ho_1_nothing')).toBeUndefined();
    expect(session.get('ho_1_nothing')).toBeUndefined();
  });

  it('numbers handoffs from one within a session', () => {
    const session = new HandoffSession(basic());
    expect(session.open({ child: 'a', refs: [] }).sequence).toBe(1);
    expect(session.open({ child: 'b', refs: [] }).sequence).toBe(2);
  });

  it('freezes the payload so it cannot drift from the binding table', () => {
    const session = new HandoffSession(basic());
    const handoff = session.open({ child: 'w', refs: ['kb/one'] });
    expect(() => {
      (handoff.payload.documents[0] as { content: string }).content = 'tampered';
    }).toThrow();
  });
});
