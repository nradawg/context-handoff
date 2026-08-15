import { describe, expect, it } from 'vitest';
import {
  ContextLedger,
  HandoffSession,
  citedRefs,
  mergeReturns,
  uncitedRefs,
} from '../src/index.js';
import { childReturn, expectRefusal } from './helpers.js';

function shared() {
  const ledger = new ContextLedger();
  ledger.add('kb/a', 'Anchors hold. Anchors hold in storms.');
  ledger.add('kb/b', 'Buoys drift.');
  ledger.add('kb/c', 'Cables snap.');
  return { ledger, session: new HandoffSession(ledger) };
}

describe('mergeReturns', () => {
  it('returns nothing for no returns', () => {
    expect(mergeReturns([])).toEqual([]);
  });

  it('refuses input that is not an array', () => {
    expectRefusal(() => mergeReturns(undefined as never), 'invalid-argument');
    expectRefusal(() => mergeReturns({} as never), 'invalid-argument');
  });

  it('keeps distinct refs distinct and preserves arrival order', () => {
    const { session } = shared();
    const a = session.open({ child: 'w1', refs: ['kb/c'] });
    const b = session.open({ child: 'w2', refs: ['kb/a'] });
    const merged = mergeReturns([
      session.receive(childReturn(a.id, [{ label: 'doc_1' }])),
      session.receive(childReturn(b.id, [{ label: 'doc_1' }])),
    ]);
    expect(citedRefs(merged)).toEqual(['kb/c', 'kb/a']);
  });

  it('refuses the same handoff twice in one merge', () => {
    const { session } = shared();
    const a = session.open({ child: 'w1', refs: ['kb/a'] });
    const resolved = session.receive(childReturn(a.id, [{ label: 'doc_1' }]));
    const err = expectRefusal(() => mergeReturns([resolved, resolved]), 'duplicate-return');
    expect(err.details['handoffId']).toBe(a.id);
  });

  it('drops an identical repeated claim inside one handoff', () => {
    const { session } = shared();
    const a = session.open({ child: 'w1', refs: ['kb/a'] });
    const merged = mergeReturns([
      session.receive(
        childReturn(a.id, [
          { label: 'doc_1', quote: 'Anchors hold in storms' },
          { label: 'doc_1', quote: 'Anchors hold in storms' },
        ]),
      ),
    ]);
    expect(merged[0]?.attributions.length).toBe(1);
  });

  it('keeps an identical claim that came from two different handoffs', () => {
    const { session } = shared();
    const a = session.open({ child: 'w1', refs: ['kb/b'] });
    const b = session.open({ child: 'w2', refs: ['kb/b'] });
    const merged = mergeReturns([
      session.receive(childReturn(a.id, [{ label: 'doc_1', quote: 'Buoys drift.' }])),
      session.receive(childReturn(b.id, [{ label: 'doc_1', quote: 'Buoys drift.' }])),
    ]);
    expect(merged.length).toBe(1);
    expect(merged[0]?.attributions.length).toBe(2);
    expect(merged[0]?.children).toEqual(['w1', 'w2']);
  });

  it('collects distinct spans in document order', () => {
    const { session } = shared();
    const a = session.open({ child: 'w1', refs: ['kb/a'] });
    const b = session.open({ child: 'w2', refs: ['kb/a'] });
    const merged = mergeReturns([
      session.receive(
        childReturn(a.id, [
          { label: 'doc_1', span: [14, 21] },
          { label: 'doc_1', span: [0, 7] },
        ]),
      ),
      session.receive(childReturn(b.id, [{ label: 'doc_1', span: [0, 7] }])),
    ]);
    expect(merged[0]?.spans).toEqual([
      [0, 7],
      [14, 21],
    ]);
  });

  it('sorts the children list so the output is stable', () => {
    const { session } = shared();
    const a = session.open({ child: 'zeta', refs: ['kb/b'] });
    const b = session.open({ child: 'alpha', refs: ['kb/b'] });
    const merged = mergeReturns([
      session.receive(childReturn(a.id, [{ label: 'doc_1' }])),
      session.receive(childReturn(b.id, [{ label: 'doc_1' }])),
    ]);
    expect(merged[0]?.children).toEqual(['alpha', 'zeta']);
  });

  it('carries the digest onto the merged citation', () => {
    const { ledger, session } = shared();
    const a = session.open({ child: 'w1', refs: ['kb/b'] });
    const merged = mergeReturns([session.receive(childReturn(a.id, [{ label: 'doc_1' }]))]);
    expect(merged[0]?.digest).toBe(ledger.get('kb/b')?.digest);
  });

  it('freezes merged citations', () => {
    const { session } = shared();
    const a = session.open({ child: 'w1', refs: ['kb/b'] });
    const merged = mergeReturns([session.receive(childReturn(a.id, [{ label: 'doc_1' }]))]);
    expect(() => {
      (merged[0] as unknown as { ref: string }).ref = 'kb/c';
    }).toThrow();
  });

  it('never exposes a child label as a key of the merged output', () => {
    const { session } = shared();
    const a = session.open({ child: 'w1', refs: ['kb/a'] });
    const merged = mergeReturns([session.receive(childReturn(a.id, [{ label: 'doc_1' }]))]);
    expect(merged[0]?.ref).toBe('kb/a');
    expect(merged[0]?.attributions[0]?.childLabel).toBe('doc_1');
  });
});

describe('coverage helpers', () => {
  it('lists refs that came back and refs that did not', () => {
    const { session } = shared();
    const a = session.open({ child: 'w1', refs: ['kb/a', 'kb/b', 'kb/c'] });
    const merged = mergeReturns([
      session.receive(childReturn(a.id, [{ label: 'doc_2' }])),
    ]);
    expect(citedRefs(merged)).toEqual(['kb/b']);
    expect(uncitedRefs(a.refs(), merged)).toEqual(['kb/a', 'kb/c']);
  });

  it('reports everything uncited when nothing came back', () => {
    const { session } = shared();
    const a = session.open({ child: 'w1', refs: ['kb/a', 'kb/b'] });
    const merged = mergeReturns([session.receive(childReturn(a.id, []))]);
    expect(uncitedRefs(a.refs(), merged)).toEqual(['kb/a', 'kb/b']);
  });
});
