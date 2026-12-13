/**
 * context-handoff
 *
 * Parent and subagent context contracts. A parent holds documents under its own
 * refs, sends a bounded subset down to a child under child local labels, and
 * resolves the child's citations back through the binding table that issued
 * those labels. Nothing crosses the boundary that the parent cannot check on the
 * way back.
 */

export { HandoffError, type HandoffErrorCode } from './errors.js';

export { ContextLedger, digestOf, type LedgerEntry } from './ledger.js';

export {
  Handoff,
  HandoffSession,
  type AliasHit,
  type HandoffBinding,
  type HandoffPayload,
  type HandoffRequest,
  type HandoffStatus,
  type SessionOptions,
} from './handoff.js';

export {
  readEnvelope,
  resolveCitations,
  type RawCitation,
  type ResolveContext,
  type ResolvedCitation,
  type ResolvedReturn,
  type ReturnEnvelope,
} from './receive.js';

export {
  citedRefs,
  mergeReturns,
  uncitedRefs,
  type Attribution,
  type MergedCitation,
} from './merge.js';

export {
  envelopeFromAnthropic,
  toAnthropicDocuments,
  type AnthropicDocumentBlock,
  type AnthropicReturnOptions,
} from './anthropic.js';
