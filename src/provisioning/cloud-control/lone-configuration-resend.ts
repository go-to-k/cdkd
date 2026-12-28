import { isDeepStrictEqual } from 'node:util';
import type { UpdateContext } from '../../types/resource.js';
import { patchTouchedTopLevelKeys } from './failed-update-marks.js';
import { patchWrittenTopLevelKeys } from '../cc-readback-omitted-removals.js';
import type { JsonPatchOp } from '../json-patch-generator.js';
import { isPlainObject, parsePointer } from '../cc-patch-model.js';
import type { MaskerFn } from '../masked-retry-logger.js';
import { onlySecretReferencesDiffer } from '../secret-reference-immutable.js';
import { refusalText } from '../cc-up-front-removal-fallback.js';
import { throwIfDeadlineExpired } from '../../deployment/resource-deadline.js';

/**
 * Services that take one configuration per update. cdkd re-sends an unchanged write-only value it
 * cannot prove AWS holds, and beside any other change that makes two. Add a row only from a
 * measurement.
 */
export const ONE_CONFIGURATION_PER_UPDATE: ReadonlyMap<
  string,
  { readonly refusal: RegExp; readonly resent: ReadonlySet<string> }
> = new Map([
  [
    'AWS::RedshiftServerless::Namespace',
    {
      refusal: /can't update multiple configurations at the same time/i,
      resent: new Set(['AdminUserPassword']),
    },
  ],
]);

/**
 * Once AWS asks for one configuration at a time, sends the template's change, then the re-sent
 * values. In the other order a password reset keeps the namespace busy past the next send's wait.
 */
export async function sendResentValuesApart<T>(
  resourceType: string,
  patch: readonly JsonPatchOp[],
  send: (ops: readonly JsonPatchOp[]) => Promise<T>,
  sides: {
    readonly desired: Readonly<Record<string, unknown>>;
    readonly previous: Readonly<Record<string, unknown>>;
    /** Keys a failed update left unproven: cdkd re-sends them, and `previous` lacks an unread one. */
    readonly unsettled: ReadonlySet<string> | undefined;
    readonly maskSecrets: MaskerFn | undefined;
    readonly onSplit: (resent: readonly string[]) => void;
    /** AWS holds the change now, and the update can still fail on the re-send. */
    readonly onOwnApplied: (own: readonly JsonPatchOp[]) => void;
  }
): Promise<T> {
  try {
    return await send(patch);
  } catch (error) {
    const row = ONE_CONFIGURATION_PER_UPDATE.get(resourceType);
    if (row === undefined || !row.refusal.test(refusalText(error) ?? '')) throw error;
    const { desired, previous, unsettled, maskSecrets } = sides;
    const isResent = (op: JsonPatchOp): boolean => {
      const [key, ...below] = parsePointer(op.path) ?? [];
      if (key === undefined || below.length > 0 || op.op === 'remove') return false;
      if (!row.resent.has(key)) return false;
      if (unsettled?.has(key) === true) return true;
      if (!Object.hasOwn(previous, key)) return false;
      const [now, before] = [desired[key], previous[key]];
      return (
        !isPlainObject(now) &&
        (isDeepStrictEqual(now, before) || onlySecretReferencesDiffer(now, before, maskSecrets))
      );
    };
    const resent = patch.filter(isResent);
    const own = patch.filter((op) => !isResent(op));
    if (resent.length === 0 || own.length === 0) throw error;
    throwIfDeadlineExpired(error);
    sides.onSplit(resent.map((op) => op.path.slice(1)));
    await send(own);
    sides.onOwnApplied(own);
    throwIfDeadlineExpired(error);
    return await send(resent);
  }
}

/** `sendResentValuesApart` for one update: keeps the caller's sent keys and the marks true. */
export async function sendOneConfigurationAtATime<T>(args: {
  readonly resourceType: string;
  readonly patch: readonly JsonPatchOp[];
  readonly send: (ops: readonly JsonPatchOp[]) => Promise<T>;
  readonly desired: Readonly<Record<string, unknown>>;
  readonly previous: Readonly<Record<string, unknown>>;
  readonly context: UpdateContext | undefined;
  /** Holds the keys of the last accepted send; gains those of the send before it. */
  readonly sentKeys: string[];
  readonly debug: (line: string) => void;
}): Promise<T> {
  const { context, debug } = args;
  let ownKeys: readonly string[] = [];
  const event = await sendResentValuesApart(args.resourceType, args.patch, args.send, {
    desired: args.desired,
    previous: args.previous,
    unsettled: context?.unsettledProperties,
    maskSecrets: context?.maskSecrets,
    onSplit: (keys) =>
      debug(
        `AWS takes one configuration per update; sending the change first, then the re-sent ${keys.join(', ')}`
      ),
    onOwnApplied: (own) => {
      ownKeys = patchWrittenTopLevelKeys(own);
      for (const key of patchTouchedTopLevelKeys(own)) context?.markUnsettled?.(key);
    },
  });
  args.sentKeys.push(...ownKeys);
  return event;
}
