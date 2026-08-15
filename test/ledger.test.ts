import { describe, expect, it } from 'vitest';
import { ContextLedger, digestOf } from '../src/index.js';
import { expectRefusal } from './helpers.js';

describe('ContextLedger', () => {
  it('records digest, code unit length and byte length separately', () => {
    const ledger = new ContextLedger();
    const entry = ledger.add('note', 'naïve café');
    expect(entry.digest).toBe(digestOf('naïve café'));
    expect(entry.length).toBe(10);
    expect(entry.bytes).toBe(12);
  });

  it('measures astral characters in code units, which is what spans are in', () => {
    const ledger = new ContextLedger();
    const entry = ledger.add('emoji', 'a\u{1F600}b');
    expect(entry.length).toBe(4);
    expect(entry.bytes).toBe(6);
  });

  it('treats a re-add of identical content as a no-op', () => {
    const ledger = new ContextLedger();
    const first = ledger.add('note', 'same text');
    const second = ledger.add('note', 'same text');
    expect(second).toBe(first);
    expect(ledger.size).toBe(1);
  });

  it('refuses a re-add of the same ref with different content', () => {
    const ledger = new ContextLedger();
    ledger.add('note', 'original');
    const err = expectRefusal(() => ledger.add('note', 'different'), 'ref-conflict');
    expect(err.message).toContain('already in this ledger');
    expect(err.details['ref']).toBe('note');
  });

  it('refuses a blank ref', () => {
    const ledger = new ContextLedger();
    expectRefusal(() => ledger.add('   ', 'text'), 'invalid-argument');
    expectRefusal(() => ledger.add('', 'text'), 'invalid-argument');
  });

  it('refuses non-string content', () => {
    const ledger = new ContextLedger();
    expectRefusal(() => ledger.add('note', 42 as unknown as string), 'invalid-argument');
    expectRefusal(() => ledger.add('note', null as unknown as string), 'invalid-argument');
  });

  it('allows empty string content, which is a document that says nothing', () => {
    const ledger = new ContextLedger();
    const entry = ledger.add('blank', '');
    expect(entry.length).toBe(0);
    expect(entry.digest).toBe(digestOf(''));
  });

  it('replaces content and changes the digest', () => {
    const ledger = new ContextLedger();
    const before = ledger.add('note', 'first');
    const after = ledger.replace('note', 'second');
    expect(after.digest).not.toBe(before.digest);
    expect(ledger.get('note')?.content).toBe('second');
  });

  it('carries meta through a replace', () => {
    const ledger = new ContextLedger();
    ledger.add('note', 'first', { source: 'crawler' });
    expect(ledger.replace('note', 'second').meta['source']).toBe('crawler');
  });

  it('refuses to replace a ref it does not hold', () => {
    const ledger = new ContextLedger();
    expectRefusal(() => ledger.replace('missing', 'text'), 'unknown-ref');
  });

  it('reports whether a remove did anything', () => {
    const ledger = new ContextLedger();
    ledger.add('note', 'text');
    expect(ledger.remove('note')).toBe(true);
    expect(ledger.remove('note')).toBe(false);
    expect(ledger.has('note')).toBe(false);
  });

  it('require throws where get returns undefined', () => {
    const ledger = new ContextLedger();
    expect(ledger.get('missing')).toBeUndefined();
    const err = expectRefusal(() => ledger.require('missing'), 'unknown-ref');
    expect(err.message).toContain('missing');
  });

  it('lists refs in insertion order', () => {
    const ledger = new ContextLedger();
    ledger.add('c', 'third');
    ledger.add('a', 'first');
    ledger.add('b', 'second');
    expect(ledger.refs()).toEqual(['c', 'a', 'b']);
  });

  it('digests differ for content that differs by one character', () => {
    expect(digestOf('refunds within 30 days')).not.toBe(digestOf('refunds within 3O days'));
  });

  it('freezes entries so a caller cannot edit content behind the digest', () => {
    const ledger = new ContextLedger();
    const entry = ledger.add('note', 'text');
    expect(() => {
      (entry as { content: string }).content = 'tampered';
    }).toThrow();
  });
});
