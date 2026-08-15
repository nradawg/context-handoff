import { describe, expect, it } from 'vitest';
import { ContextLedger, HandoffSession, mergeReturns } from '../src/index.js';
import { childReturn, expectRefusal } from './helpers.js';

/**
 * These are the tests the module exists for. Every one of them passes trivially
 * in an implementation that treats the child's label as a name in the parent's
 * namespace, and every one of them produces a wrong answer that looks right.
 */

function nineDocLedger(): ContextLedger {
  const ledger = new ContextLedger();
  const names = ['alpha', 'beta', 'gamma', 'delta', 'epsilon', 'zeta', 'eta', 'theta', 'iota'];
  names.forEach((name, i) => {
    ledger.add(`kb/${name}`, `Document ${i + 1} is about ${name}. It says ${name} rates fell.`);
  });
  return ledger;
}

describe('the child label space is not the parent label space', () => {
  it("resolves the child's doc_2 to the ref that was bound, not the parent's second document", () => {
    const ledger = nineDocLedger();
    const session = new HandoffSession(ledger);
    const handoff = session.open({ child: 'reader', refs: ['kb/theta', 'kb/iota'] });

    expect(handoff.payload.documents.map((d) => d.label)).toEqual(['doc_1', 'doc_2']);

    const resolved = session.receive(
      childReturn(handoff.id, [{ label: 'doc_2', quote: 'iota rates fell' }]),
    );

    expect(resolved.citations[0]?.ref).toBe('kb/iota');
    // The naive answer. Index two of the parent's own list is a real document
    // with real content, which is why nothing downstream would catch it.
    expect(resolved.citations[0]?.ref).not.toBe('kb/beta');
  });

  it('never leaks parent refs into the payload the child receives', () => {
    const ledger = nineDocLedger();
    const session = new HandoffSession(ledger);
    const handoff = session.open({ child: 'reader', refs: ['kb/theta', 'kb/iota'] });
    const wire = JSON.stringify(handoff.payload);
    expect(wire).not.toContain('kb/theta');
    expect(wire).not.toContain('kb/iota');
    expect(wire).toContain('doc_1');
  });

  it('refuses a label that is a real parent ref but was never bound', () => {
    const ledger = new ContextLedger();
    ledger.add('src_1', 'first source');
    ledger.add('src_2', 'second source');
    const session = new HandoffSession(ledger);
    const handoff = session.open({ child: 'reader', refs: ['src_1'], labelPrefix: 'doc' });

    // "src_2" resolves perfectly well in the parent ledger. That is the trap.
    const err = expectRefusal(
      () => session.receive(childReturn(handoff.id, [{ label: 'src_2' }])),
      'unbound-label',
    );
    expect(err.message).toContain('never bound');
    expect(err.details['bound']).toEqual(['doc_1']);
  });

  it('refuses to issue a child label that is also a parent ref', () => {
    const ledger = new ContextLedger();
    ledger.add('doc_1', 'a parent document that happens to be named like a child label');
    ledger.add('report/q3', 'the document actually being delegated');
    const session = new HandoffSession(ledger);

    const err = expectRefusal(
      () => session.open({ child: 'reader', refs: ['report/q3'] }),
      'label-collision',
    );
    expect(err.details['label']).toBe('doc_1');
  });

  it('names the other handoff when a label belongs to a sibling delegation', () => {
    const ledger = nineDocLedger();
    const session = new HandoffSession(ledger);
    const a = session.open({ child: 'reader-a', refs: ['kb/alpha'] });
    const b = session.open({ child: 'reader-b', refs: ['kb/beta', 'kb/gamma'] });

    // reader-a only ever had doc_1. Ask it about doc_2, which exists in b.
    const err = expectRefusal(
      () => session.receive(childReturn(a.id, [{ label: 'doc_2' }])),
      'unbound-label',
    );
    expect(err.message).toContain(b.id);
    expect(err.message).toContain('kb/gamma');
    expect(err.details['alsoBoundIn']).toEqual([
      { handoffId: b.id, child: 'reader-b', ref: 'kb/gamma' },
    ]);
  });

  it('explains differently when the label exists nowhere at all', () => {
    const ledger = nineDocLedger();
    const session = new HandoffSession(ledger);
    const handoff = session.open({ child: 'reader', refs: ['kb/alpha'] });

    const err = expectRefusal(
      () => session.receive(childReturn(handoff.id, [{ label: 'doc_7' }])),
      'unbound-label',
    );
    expect(err.message).toContain('invented the label');
    expect(err.details['alsoBoundIn']).toEqual([]);
  });
});

describe('fan-in does not collapse two children onto one label', () => {
  it('keeps two documents apart when both children call theirs doc_1', () => {
    const ledger = nineDocLedger();
    const session = new HandoffSession(ledger);
    const a = session.open({ child: 'reader-a', refs: ['kb/alpha'] });
    const b = session.open({ child: 'reader-b', refs: ['kb/beta'] });

    const rawA = childReturn(a.id, [{ label: 'doc_1', quote: 'alpha rates fell' }]);
    const rawB = childReturn(b.id, [{ label: 'doc_1', quote: 'beta rates fell' }]);

    // What a label keyed merge would have produced.
    const naive = new Map<string, unknown>();
    for (const raw of [rawA, rawB]) {
      for (const c of (raw as { citations: { label: string }[] }).citations) {
        naive.set(c.label, c);
      }
    }
    expect(naive.size).toBe(1);

    const merged = mergeReturns([session.receive(rawA), session.receive(rawB)]);
    expect(merged.length).toBe(2);
    expect(merged.map((m) => m.ref)).toEqual(['kb/alpha', 'kb/beta']);
    expect(merged[0]?.attributions[0]?.quote).toBe('alpha rates fell');
    expect(merged[1]?.attributions[0]?.quote).toBe('beta rates fell');
  });

  it('merges two children onto one document when the refs really do match', () => {
    const ledger = nineDocLedger();
    const session = new HandoffSession(ledger);
    // Different label positions for the same parent document, on purpose.
    const a = session.open({ child: 'reader-a', refs: ['kb/alpha', 'kb/delta'] });
    const b = session.open({ child: 'reader-b', refs: ['kb/beta', 'kb/gamma', 'kb/delta'] });

    const merged = mergeReturns([
      session.receive(childReturn(a.id, [{ label: 'doc_2', note: 'a' }])),
      session.receive(childReturn(b.id, [{ label: 'doc_3', note: 'b' }])),
    ]);

    expect(merged.length).toBe(1);
    expect(merged[0]?.ref).toBe('kb/delta');
    expect(merged[0]?.children).toEqual(['reader-a', 'reader-b']);
    expect(merged[0]?.attributions.map((x) => x.childLabel)).toEqual(['doc_2', 'doc_3']);
  });

  it('counts distinct children rather than attributions for corroboration', () => {
    const ledger = nineDocLedger();
    const session = new HandoffSession(ledger);
    const a = session.open({ child: 'reader-a', refs: ['kb/alpha'] });

    const merged = mergeReturns([
      session.receive(
        childReturn(a.id, [
          { label: 'doc_1', note: 'first pass' },
          { label: 'doc_1', note: 'second pass' },
          { label: 'doc_1', note: 'third pass' },
        ]),
      ),
    ]);

    expect(merged[0]?.attributions.length).toBe(3);
    expect(merged[0]?.children).toEqual(['reader-a']);
  });
});

describe('a quote is checked against the document the label actually names', () => {
  it('catches a citation whose text lives in a different document', () => {
    const ledger = nineDocLedger();
    const session = new HandoffSession(ledger);
    const handoff = session.open({ child: 'reader', refs: ['kb/alpha', 'kb/beta'] });

    const err = expectRefusal(
      () => session.receive(childReturn(handoff.id, [{ label: 'doc_1', quote: 'beta rates fell' }])),
      'quote-not-found',
    );
    expect(err.details['ref']).toBe('kb/alpha');
    expect(err.message).toContain('does not occur anywhere');
  });

  it('accepts the same quote once it is attached to the right label', () => {
    const ledger = nineDocLedger();
    const session = new HandoffSession(ledger);
    const handoff = session.open({ child: 'reader', refs: ['kb/alpha', 'kb/beta'] });

    const resolved = session.receive(
      childReturn(handoff.id, [{ label: 'doc_2', quote: 'beta rates fell' }]),
    );
    expect(resolved.citations[0]?.ref).toBe('kb/beta');
  });
});

describe('index rebinding under a stable ref', () => {
  it('refuses a return whose document was rewritten after the handoff went out', () => {
    const ledger = new ContextLedger();
    ledger.add('policy/current', 'Refunds are issued within 30 days.');
    const session = new HandoffSession(ledger);
    const handoff = session.open({ child: 'reader', refs: ['policy/current'] });

    ledger.replace('policy/current', 'Refunds are issued within 7 days.');

    const err = expectRefusal(
      () =>
        session.receive(
          childReturn(handoff.id, [{ label: 'doc_1', quote: 'within 30 days' }]),
        ),
      'content-changed',
    );
    expect(err.details['ref']).toBe('policy/current');
    expect(err.details['reason']).toBe('rewritten');
    expect(err.details['sentDigest']).not.toBe(err.details['currentDigest']);
  });

  it('accepts a rewrite that restored byte identical content', () => {
    const ledger = new ContextLedger();
    ledger.add('policy/current', 'Refunds are issued within 30 days.');
    const session = new HandoffSession(ledger);
    const handoff = session.open({ child: 'reader', refs: ['policy/current'] });

    ledger.replace('policy/current', 'Refunds are issued within 7 days.');
    ledger.replace('policy/current', 'Refunds are issued within 30 days.');

    const resolved = session.receive(
      childReturn(handoff.id, [{ label: 'doc_1', quote: 'within 30 days' }]),
    );
    expect(resolved.citations[0]?.ref).toBe('policy/current');
  });

  it('refuses when the ref was removed entirely', () => {
    const ledger = new ContextLedger();
    ledger.add('policy/current', 'Refunds are issued within 30 days.');
    const session = new HandoffSession(ledger);
    const handoff = session.open({ child: 'reader', refs: ['policy/current'] });
    expect(ledger.remove('policy/current')).toBe(true);

    const err = expectRefusal(
      () => session.receive(childReturn(handoff.id, [{ label: 'doc_1' }])),
      'content-changed',
    );
    expect(err.details['reason']).toBe('removed');
  });

  it('refuses to merge two children that read different content under one ref', () => {
    const ledger = new ContextLedger();
    ledger.add('policy/current', 'Refunds are issued within 30 days.');
    const session = new HandoffSession(ledger);

    const a = session.open({ child: 'reader-a', refs: ['policy/current'] });
    const first = session.receive(
      childReturn(a.id, [{ label: 'doc_1', quote: 'within 30 days' }]),
    );

    ledger.replace('policy/current', 'Refunds are issued within 7 days.');
    const b = session.open({ child: 'reader-b', refs: ['policy/current'] });
    const second = session.receive(
      childReturn(b.id, [{ label: 'doc_1', quote: 'within 7 days' }]),
    );

    const err = expectRefusal(() => mergeReturns([first, second]), 'divergent-content');
    expect(err.details['ref']).toBe('policy/current');
    expect(err.details['children']).toEqual(['reader-a', 'reader-b']);
  });
});

describe('a return belongs to exactly one handoff', () => {
  it('refuses a handoff id this session never issued', () => {
    const ledger = nineDocLedger();
    const other = new HandoffSession(nineDocLedger());
    const strayId = other.open({ child: 'reader', refs: ['kb/alpha'] }).id;

    const session = new HandoffSession(ledger);
    session.open({ child: 'reader', refs: ['kb/alpha'] });

    const err = expectRefusal(
      () => session.receive(childReturn(strayId, [{ label: 'doc_1' }])),
      'unknown-handoff',
    );
    expect(err.details['handoffId']).toBe(strayId);
  });

  it('refuses a second return for the same handoff', () => {
    const ledger = nineDocLedger();
    const session = new HandoffSession(ledger);
    const handoff = session.open({ child: 'reader', refs: ['kb/alpha'] });
    const raw = childReturn(handoff.id, [{ label: 'doc_1' }]);

    session.receive(raw);
    const err = expectRefusal(() => session.receive(raw), 'handoff-closed');
    expect(err.details['status']).toBe('received');
  });

  it('refuses a return presented as coming from the wrong child', () => {
    const ledger = nineDocLedger();
    const session = new HandoffSession(ledger);
    const handoff = session.open({ child: 'reader-a', refs: ['kb/alpha'] });

    const err = expectRefusal(
      () => session.receive(childReturn(handoff.id, [{ label: 'doc_1' }]), 'reader-b'),
      'child-mismatch',
    );
    expect(err.details['expected']).toBe('reader-a');
    expect(err.details['presented']).toBe('reader-b');
  });

  it('gives two byte identical handoffs to one child different ids', () => {
    const ledger = nineDocLedger();
    const session = new HandoffSession(ledger);
    const a = session.open({ child: 'reader', refs: ['kb/alpha'] });
    const b = session.open({ child: 'reader', refs: ['kb/alpha'] });
    expect(a.id).not.toBe(b.id);
    expect(a.payload.documents).toEqual(b.payload.documents);
  });

  it('gives two supervisors doing identical work different ids', () => {
    // Without this, two schedulers running the same fan-out over the same ledger
    // derive the same handoff ids, and a return misrouted between them resolves
    // against the wrong binding table with nothing to catch it.
    const one = new HandoffSession(nineDocLedger());
    const two = new HandoffSession(nineDocLedger());
    expect(one.id).not.toBe(two.id);
    expect(one.open({ child: 'reader', refs: ['kb/alpha'] }).id).not.toBe(
      two.open({ child: 'reader', refs: ['kb/alpha'] }).id,
    );
  });

  it('reproduces ids exactly when the session id is pinned', () => {
    const one = new HandoffSession(nineDocLedger(), { sessionId: 'run-42' });
    const two = new HandoffSession(nineDocLedger(), { sessionId: 'run-42' });
    expect(one.open({ child: 'reader', refs: ['kb/alpha'] }).id).toBe(
      two.open({ child: 'reader', refs: ['kb/alpha'] }).id,
    );
  });

  it('refuses a blank pinned session id', () => {
    expectRefusal(
      () => new HandoffSession(nineDocLedger(), { sessionId: '  ' }),
      'invalid-argument',
    );
  });
});
