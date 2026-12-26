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

const CFN_STACK_ID =
  /^arn:[^:]+:cloudformation:[^:]+:[^:]+:stack\/[a-zA-Z][-a-zA-Z0-9]{0,127}\/([a-zA-Z0-9-]+)$/;

/** A CloudFormation StackId's tail; `undefined` for anything else. */
export function cfnStackIdTailOf(stackId: unknown): string | undefined {
  return typeof stackId === 'string' ? CFN_STACK_ID.exec(stackId)?.[1] : undefined;
}

/**
 * The tail, or a migrated stack's whole CloudFormation StackId, which `stackIdArn` serves as it
 * is. A bad value or marker must refuse, not fall back: resources were named from the value.
 */
export function stackIdTailOf(
  state:
    | { stackIdFromInstance?: unknown; stackInstanceId?: unknown; migratedStackId?: unknown }
    | null
    | undefined,
  stackLabel: string
): string | undefined {
  const migrated = state?.migratedStackId;
  if (migrated !== undefined) {
    if (cfnStackIdTailOf(migrated) !== undefined) return migrated as string;
    throw new Error(
      `The state record of ${stackLabel} holds a migratedStackId that is not a CloudFormation ` +
        'StackId. cdkd does not derive another AWS::StackId, since resources may be named from ' +
        'it; restore the field from an earlier version of state.json.'
    );
  }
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
