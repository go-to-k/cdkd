import { createHash } from 'node:crypto';
import { stackInstanceIdOf } from './stack-instance-id.js';

export const LEGACY_STACK_ID_TAIL = 'cdkd';

/**
 * Changing this derivation changes the `AWS::StackId` of deployed stacks and the names derived
 * from it.
 */
export function stackIdTailFromInstanceId(stackInstanceId: string): string {
  const bytes = createHash('sha256')
    .update('AWS::StackId')
    .update('\u0000')
    .update(stackInstanceId)
    .digest()
    .subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** A bad marker must refuse, not fall back: resources were named from the derived value. */
export function stackIdTailOf(
  state: { stackIdFromInstance?: unknown; stackInstanceId?: unknown } | null | undefined,
  stackLabel: string
): string | undefined {
  const marker = state?.stackIdFromInstance;
  if (marker === undefined) return undefined;
  if (marker !== true) {
    throw new Error(
      `The state record of ${stackLabel} holds a stackIdFromInstance that is not true. cdkd does ` +
        'not guess whether its AWS::StackId derives from its stackInstanceId, since resources may ' +
        'be named from it; restore the field from an earlier version of state.json.'
    );
  }
  const id = stackInstanceIdOf(state, stackLabel);
  if (id === undefined) {
    throw new Error(
      `The state record of ${stackLabel} marks its AWS::StackId as derived from its stackInstanceId, ` +
        'but holds no stackInstanceId. cdkd does not fall back to the legacy value, since resources ' +
        'may be named from it; restore the field from an earlier version of state.json.'
    );
  }
  return stackIdTailFromInstanceId(id);
}
