import type { ResolverContext } from '../../intrinsic-function-resolver.js';
import { eachAttributeRead } from '../../nested-output-reads.js';
import { takenFnIfArms } from '../../recreate-target-readers.js';
import { dispatchedIntrinsicKeyOf } from '../../secret-redaction/dispatched-intrinsic.js';
import {
  holdsMaskLeaf,
  isMaskLeaf,
  valueMentionsDynamicReference,
} from '../../secret-redaction/recorded-secrecy.js';
import { isSingleDynamicReferenceToken } from '../../secret-redaction.js';

const isMixedText = (value: unknown): boolean =>
  typeof value === 'string' &&
  valueMentionsDynamicReference(value) &&
  !isSingleDynamicReferenceToken(value);

/**
 * A producer this run did not send leaves its reader only the mask. Text composed around that mask
 * is no value to compare: where the inputs did not move, take the recorded mask. The same where an
 * older cdkd masked a text that this one records with its references.
 */
export async function withUnreadComposedLeaves(args: {
  desired: Record<string, unknown>;
  recorded: Record<string, unknown>;
  templateProps: Record<string, unknown>;
  context: Pick<ResolverContext, 'redactedAttributeReads' | 'conditions'>;
  inputsUnmoved: (key: string) => Promise<boolean>;
  /** Takes the properties whose recorded mask is kept. */
  keptKeys: Set<string>;
}): Promise<Record<string, unknown>> {
  const { desired, recorded, templateProps, context } = args;
  const unread = new Set(
    (context.redactedAttributeReads ?? []).flatMap((read) =>
      read.kind === 'attribute' && read.logicalId !== undefined ? [read.logicalId] : []
    )
  );
  const readsUnread = (node: unknown): boolean => {
    let found = false;
    eachAttributeRead(takenFnIfArms(node, context.conditions ?? {}), (target) => {
      found ||= unread.has(target);
    });
    return found;
  };
  const walk = (node: unknown, now: unknown, was: unknown): unknown => {
    if (node === null || typeof node !== 'object') return now;
    if (!Array.isArray(node) && dispatchedIntrinsicKeyOf(node) !== undefined) {
      return isMaskLeaf(was) && !isMaskLeaf(now) && (isMixedText(now) || readsUnread(node))
        ? was
        : now;
    }
    if (now === null || typeof now !== 'object' || was === null || typeof was !== 'object') {
      return now;
    }
    if (Array.isArray(node)) {
      if (!Array.isArray(now) || !Array.isArray(was)) return now;
      if (now.length !== node.length || was.length !== node.length) return now;
      return now.map((item, i) => walk(node[i], item, was[i]));
    }
    return Object.fromEntries(
      Object.entries(now).map(([key, item]) => [
        key,
        Object.hasOwn(node, key) && Object.hasOwn(was, key)
          ? walk(
              (node as Record<string, unknown>)[key],
              item,
              (was as Record<string, unknown>)[key]
            )
          : item,
      ])
    );
  };
  const out = { ...desired };
  for (const key of Object.keys(desired)) {
    if (!Object.hasOwn(templateProps, key) || !holdsMaskLeaf(recorded[key])) continue;
    const next = walk(templateProps[key], desired[key], recorded[key]);
    if (JSON.stringify(next) === JSON.stringify(desired[key])) continue;
    if (!(await args.inputsUnmoved(key))) continue;
    out[key] = next;
    args.keptKeys.add(key);
  }
  return out;
}
