import type { IntrinsicFunctionResolver } from '../../intrinsic-function-resolver.js';
import { dynamicReferenceTokens, wholeStringLeavesOf } from '../../secret-redaction.js';
import { dynamicReferenceSpans } from '../../secret-redaction/redact-path.js';
import type { RedactedAttributeRead, ResolverContext } from '../context.js';
import { pushRedactedAttributeRead } from './secrecy.js';

export function referenceTokensIn(value: unknown): string[] {
  return [...wholeStringLeavesOf(value)].flatMap((leaf) => dynamicReferenceTokens(leaf));
}

/** A recorded reference a read served as text. The enclosing `Fn::Sub` or `Fn::Join` decides first. */
export function pushUnresolvedRead(
  resolver: IntrinsicFunctionResolver,
  context: ResolverContext,
  read: RedactedAttributeRead
): void {
  const bag = context.unresolvedReads ?? context.redactedAttributeReads;
  pushRedactedAttributeRead(
    resolver,
    bag === undefined ? context : { ...context, redactedAttributeReads: bag },
    read
  );
}

interface PieceReferences {
  readonly whole: readonly string[];
  readonly cut: boolean;
}

const referencesOfPieces = new WeakMap<readonly unknown[], readonly PieceReferences[]>();

/**
 * Which references of `text` each piece of its split holds. A cut reference moves every later
 * piece away from where the value itself would put it.
 */
export function noteSplitReferences(
  pieces: readonly string[],
  text: string,
  delimiter: string
): void {
  const spans = dynamicReferenceSpans(text);
  if (spans.length === 0) return;
  let start = 0;
  let cut = false;
  referencesOfPieces.set(
    pieces,
    pieces.map((piece) => {
      const from = start;
      const to = from + piece.length;
      start = to + delimiter.length;
      const whole = spans.filter((span) => span.start >= from && span.end <= to);
      cut ||= spans.some((span) => span.start < to && span.end > from && !whole.includes(span));
      return { whole: whole.map((span) => text.slice(span.start, span.end)), cut };
    })
  );
}

export interface PartReads {
  readonly context: ResolverContext;
  /** `text` is what the part put into the string, before `result` had its references resolved. */
  settle(text: string, result: string): void;
  /** For the list of an `Fn::Select`: only the item taken counts. */
  settleItem(list: readonly unknown[], position: number): void;
}

/**
 * `Fn::Sub` and `Fn::Join` resolve the references in their own result, so a read they completed is
 * no longer a reference. One whose text was cut first is.
 */
export function openPartReads(
  resolver: IntrinsicFunctionResolver,
  context: ResolverContext
): PartReads {
  if (context.redactedAttributeReads === undefined) {
    return { context, settle: () => undefined, settleItem: () => undefined };
  }
  const reads: RedactedAttributeRead[] = [];
  return {
    context: { ...context, unresolvedReads: reads },
    settle: (text, result) => {
      for (const read of reads) {
        const tokens = read.unresolvedReferences ?? [];
        const whole = read.cutReference !== true && tokens.every((token) => text.includes(token));
        if (whole && !tokens.some((token) => result.includes(token))) continue;
        pushUnresolvedRead(resolver, context, read);
      }
    },
    settleItem: (list, position) => {
      // allow-template-keyed-bag-read: a bounds-checked array index
      const pieces = referencesOfPieces.get(list)?.[position];
      // allow-template-keyed-bag-read: a bounds-checked array index
      const held = pieces?.whole ?? referenceTokensIn(list[position]);
      for (const read of reads) {
        const cut = read.cutReference === true || pieces?.cut === true;
        const unresolvedReferences = (read.unresolvedReferences ?? []).filter((token) =>
          held.includes(token)
        );
        if (!cut && unresolvedReferences.length === 0) continue;
        pushUnresolvedRead(resolver, context, {
          ...read,
          unresolvedReferences,
          ...(cut && { cutReference: true as const }),
        });
      }
    },
  };
}
