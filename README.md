# context-handoff

Send a bounded slice of context down to a subagent, and get a bounded answer back that resolves to the document you actually meant.

```ts
import { ContextLedger, HandoffSession, mergeReturns } from 'context-handoff';

const ledger = new ContextLedger();
ledger.add('kb/policy-2019', policy2019);
ledger.add('kb/policy-2024', policy2024);
ledger.add('kb/memo-q3', memoQ3);

const session = new HandoffSession(ledger, { maxHandoffBytes: 40_000 });

// Down: the child sees doc_1 and doc_2 and nothing else.
const a = session.open({ child: 'researcher-a', refs: ['kb/policy-2019', 'kb/memo-q3'] });
const b = session.open({ child: 'researcher-b', refs: ['kb/policy-2024'] });
await dispatch(a.payload);
await dispatch(b.payload);

// Up: each label is read in the table that issued it, and nowhere else.
const merged = mergeReturns([
  session.receive(await collect('researcher-a')),
  session.receive(await collect('researcher-b')),
]);

merged[0].ref;        // 'kb/policy-2019', the parent's own identifier
merged[0].children;   // ['researcher-a'], distinct witnesses
```

## The child's doc_2 is not your doc_2

A parent holds nine documents. It delegates two of them to a subagent, which sees them as `doc_1` and `doc_2` because that is all a subagent should see. The subagent answers and cites `doc_2`.

The obvious resolution is to look `doc_2` up in the parent's own list. That lookup succeeds. It returns a real document, with real text, from a real source, and the resulting citation reads perfectly. It is also the wrong document, and nothing downstream can tell: both indices were valid, both documents exist, and the quote and the attribution were never checked against each other. A reviewer reads a plausible claim next to a plausible source and moves on.

So a label here is not a name. It is a key into one specific handoff's binding table, and `bindingFor()` is the only way to read it:

```ts
const handoff = session.open({ child: 'reader', refs: ['kb/theta', 'kb/iota'] });
// child says doc_2
session.receive({ handoffId: handoff.id, citations: [{ label: 'doc_2' }] })
  .citations[0].ref;   // 'kb/iota', not the parent's second document
```

A label that this handoff did not bind has no meaning at all, so the answer is a refusal rather than a fallback. The error distinguishes the two cases that matter:

```
The return for handoff "ho_1_6e4f2c16298a" cites "doc_2", which that handoff never bound.
It bound "doc_1". That label does bind in handoff "ho_2_48b5076e8ede" (child "reader-b",
ref "kb/gamma"), so this is most likely a return routed to the wrong handoff or a child
that was shown another child's context. Resolving it there would attribute this child's
reading to a document it never saw.
```

The same reasoning rules out one shortcut that looks harmless: giving the child the parent's own ref as its label. That removes the translation, and with it every chance to notice that a return arrived at the wrong supervisor. It also leaks the parent's namespace into a prompt, which is how a child learns to cite documents it was never given. `open()` goes further and refuses at seal time if a generated label happens to collide with a real parent ref, because a label that resolves in two namespaces at once is the bug in miniature.

## Fan-in is where it gets expensive

Two children each get one document. Both call theirs `doc_1`. Both answer. A merge keyed on the label collapses them into a single citation whose quote comes from one document and whose attribution comes from the other, decided by arrival order.

```ts
const naive = new Map();          // keyed on the child's label
naive.set('doc_1', fromChildA);
naive.set('doc_1', fromChildB);   // child A's finding is gone
naive.size;                       // 1

mergeReturns([resolvedA, resolvedB]).length;   // 2
```

`mergeReturns` keys on the parent ref, which makes the collision structurally impossible rather than merely unlikely. It only accepts `ResolvedReturn` values, and those can only be produced by a session that owned the binding table, so there is no path where an unverified label reaches the merge at all.

The inverse case matters just as much. When two children cite different labels that bind to the same parent ref, that is one document with two readings, and the merge folds them into one citation carrying both attributions. A label keyed merge reports two sources agreeing, which is fabricated corroboration. `MergedCitation.children` is the honest denominator: distinct child ids, so one child citing the same document three times counts once.

## Rebinding under a stable ref

The other half of the aliasing problem does not need two children. A parent reindexes, refetches, or rewrites an entry, and the ref survives while the document under it does not. Every check still passes. The ref resolves, the document exists, the citation reads fine, and the child's sentence is now attached to text it never saw.

Each binding snapshots a sha256 of the content at the moment the handoff was sealed, and `receive()` compares it:

```
The citation "doc_1" resolves to ref "policy/current", whose content changed after the
handoff went out (sent 7294ffb1d1eb, ledger now holds eeb2f7f0cc6a). The ref is still
valid and still names a real document, which is exactly why this has to fail loudly.
```

Identity is content addressed rather than a revision counter, on purpose. A parent that rewrites an entry with byte identical content has not changed what the child read, and failing that return would teach the caller to switch the check off. Rewriting to something new and then back again also passes, because by then the words really are the words the child was shown.

Quotes are the second line of defence, and they catch an aliased citation even when the label mapping itself is sound. A quote given with a span must match that span exactly. A quote given without one must occur in the document at least once, and its span is filled in only when the quote is unique: taking the first of four matches would hand a reviewer an exact looking offset that is right one time in four, so `span` stays undefined and `quoteOccurrences` says why.

## Bounded in both directions

Both budgets refuse rather than truncate, for the same reason in each direction.

Downward, a child that silently loses the tail of its document set still answers, and it answers by citing the nearest document it did get. `open()` fails with the byte overage and the ref list rather than dropping documents.

Upward, a return that is trimmed to the first N citations looks complete to the merge that follows, and the evidence that fell off the end is never counted. `receive()` fails with the count and the limit. The quote budget is cumulative across the return, which is how a child that copied its whole context back up gets caught.

A handoff is received at most once. Ids are derived rather than random so a pinned `sessionId` reproduces a whole run, but the session id is part of that derivation: without it, two supervisors doing identical work over the same ledger derive identical handoff ids and would accept each other's returns. `abandon()` closes an id for a child that crashed, so a late return cannot be folded in after the parent moved on.

## Using it with the Anthropic Messages API

With citations enabled, the Messages API names a cited document by `document_index`, its position among the document blocks of that one request. That index is a child local label, so the same rule applies: it is translated through the handoff that built the request and nothing else.

```ts
import { envelopeFromAnthropic, toAnthropicDocuments } from 'context-handoff';

const handoff = session.open({ child: 'reader', refs: ['kb/theta', 'kb/iota'] });

const reply = await client.messages.create({
  model,
  max_tokens: 1024,
  messages: [{
    role: 'user',
    content: [...toAnthropicDocuments(handoff.payload), { type: 'text', text: question }],
  }],
});

const resolved = session.receive(envelopeFromAnthropic(handoff, reply));
resolved.citations[0].ref;   // the parent ref, with the quoted text checked against it
```

`toAnthropicDocuments` emits one plain text document block per label, titled with the label. `envelopeFromAnthropic` reads the `char_location` citations off the reply's text blocks and joins the text into `summary`. It refuses with `malformed-return` when an index is outside the handoff, when the title at an index is not the label that was sent, or when the reply carries a citation type other than `char_location`. If the request has other document blocks ahead of the handoff's, pass `{ firstDocumentIndex }`.

The API's character offsets are not forwarded as spans, because they are not documented as UTF-16 offsets and this library verifies spans in UTF-16. The quoted text is forwarded and `receive()` checks that it occurs in the document. There are no adapters for other providers yet.

## Known limitations

**Spans are UTF-16 code unit offsets.** That is what `String.prototype.slice` uses, so verification is exact, but a child counting in code points or in bytes will produce offsets that fail the bounds check or match the wrong text. Prefer quotes over spans when the child cannot be relied on to count the same way.

**The handoff byte budget counts document content and labels, not envelope framing.** Your serialization, your prompt scaffolding, and any tool schemas around the payload are not measured. Subtract them from `maxHandoffBytes` yourself if the number needs to be a true wire budget.

**Handoff ids are correctness identifiers, not capability tokens.** A child that can guess or observe another handoff's id can present a return under it, and the labels will be read in that handoff's table. The bindings, digests, spans and quotes all still have to check out, so a wrong document is caught, but the routing itself is not authenticated. Keep the transport trusted.

**Everything is in memory and single process.** There is no persistence and no locking, so a `HandoffSession` cannot be shared across workers or survive a restart. Fan-out inside one supervisor is the supported shape.

**Content must be text.** Digests, spans and quotes are all defined over strings, so structured documents have to be serialized before they go in the ledger, and the child has to be shown the same serialization the parent verifies against.

## Test

```bash
npm install
npm test   # 112 tests: aliasing, fan-in collapse, rebinding, budgets, malformed returns, Anthropic adapter
```

## License

MIT
