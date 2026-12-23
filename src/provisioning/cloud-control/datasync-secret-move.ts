import {
  enclosingDeadlineRemainingMs,
  throwIfDeadlineExpired,
} from '../../deployment/resource-deadline.js';
import { safeMsg } from '../../utils/display-safe.js';
import type { UpdateContext } from '../../types/resource.js';
import { InterruptedWaitError } from '../interrupt-watch.js';
import type { JsonPatchOp } from '../json-patch-generator.js';
import { waitUnlessInterrupted } from './handler-settle.js';

const MEASURED_LOCATIONS: ReadonlySet<string> = new Set([
  'AWS::DataSync::LocationAzureBlob',
  'AWS::DataSync::LocationFSxWindows',
  'AWS::DataSync::LocationObjectStorage',
]);

type Bag = Readonly<Record<string, unknown>>;

function kmsKeyOf(bag: Bag | undefined): string | undefined {
  const block = bag?.['CmkSecretConfig'];
  if (typeof block !== 'object' || block === null) return undefined;
  const key = (block as Bag)['KmsKeyArn'];
  return typeof key === 'string' && key.startsWith('arn:') ? key : undefined;
}

/**
 * The key a move to a customer-managed secret took off, by location; `undefined` if AWS held none.
 * A rollback in this process restores it, as the record may hold no observed values.
 */
const keysTakenOff = new Map<string, string | undefined>();

/**
 * Cloud Control refuses to remove the CmkSecretConfig block, whose SecretArn is read-only: removing
 * its one writable member drops the block, which DataSync refuses beside CustomSecretConfig.
 */
export async function withDataSyncSecretMove(
  resourceType: string,
  patch: JsonPatchOp[],
  desired: Bag,
  readLive: (purpose: string) => Promise<Record<string, unknown> | undefined>,
  site: {
    readonly logicalId: string;
    readonly physicalId: string;
    readonly warn: (message: string) => void;
  },
  context?: Pick<UpdateContext, 'replayingState' | 'restoredObservedProperties'>
): Promise<JsonPatchOp[]> {
  if (!MEASURED_LOCATIONS.has(resourceType)) return patch;
  if (desired['CmkSecretConfig'] !== undefined) return patch;
  if (desired['CustomSecretConfig'] === undefined) {
    if (context?.replayingState !== true || !leavesCustomSecret(patch)) return patch;
    // AWS keeps the key of a block the template drops, so the revert puts back an undeclared one.
    const observed = context.restoredObservedProperties;
    const seen = keysTakenOff.has(site.physicalId);
    const held = seen ? keysTakenOff.get(site.physicalId) : kmsKeyOf(observed);
    if (held === undefined) {
      if (observed === undefined && !seen) {
        site.warn(
          safeMsg`  ${site.logicalId}: cdkd has no record of a KMS key this location had before this deploy, so DataSync ` +
            `stores the secret under the AWS managed key. If it had one, declare it in CmkSecretConfig and deploy again.`
        );
      }
      return patch;
    }
    return [...patch, { op: 'add', path: '/CmkSecretConfig', value: { KmsKeyArn: held } }];
  }
  const rest = patch.filter((op) => op.path !== '/CmkSecretConfig');
  if (rest.length === patch.length && !rest.some((op) => op.path === '/CustomSecretConfig')) {
    return patch;
  }
  const live = await readLive('drop the secret DataSync manages');
  const taken = kmsKeyOf(live);
  if (context?.replayingState === true) {
    // An older deploy's record, not this key, says what a further revert restores.
    keysTakenOff.delete(site.physicalId);
  } else if (live !== undefined && (taken !== undefined || !keysTakenOff.has(site.physicalId))) {
    // A retried move finds the key already gone: keep the one the first attempt took off.
    keysTakenOff.set(site.physicalId, taken);
  }
  if (taken === undefined) return rest;
  return [{ op: 'remove', path: '/CmkSecretConfig/KmsKeyArn' }, ...rest];
}

function leavesCustomSecret(patch: readonly JsonPatchOp[]): boolean {
  return patch.some((op) => op.op === 'remove' && op.path === '/CustomSecretConfig');
}

const SECRET_NAME_HELD = /Unable to write secret in Secrets Manager/i;

function nameHeld(error: unknown): boolean {
  return error instanceof Error && SECRET_NAME_HELD.test(error.message);
}

const SECRET_RESEND_DELAYS_MS: readonly number[] = [5_000, 10_000, 15_000, 30_000];

const resendsUsed = new WeakMap<object, number>();
const lastRefusals = new WeakMap<object, unknown>();
const sentWithoutKey = new WeakSet<object>();

/**
 * DataSync re-uses the name of the secret it deleted, which stays held for a while; the refusal
 * changes nothing. `owner` is one update() call: every re-send around this one shares its budget.
 */
export async function resendWhileSecretNameHeld<T>(
  resourceType: string,
  patch: readonly JsonPatchOp[],
  send: (patch: readonly JsonPatchOp[]) => Promise<T>,
  options: {
    readonly owner: object;
    readonly logicalId: string;
    readonly sleep: (ms: number) => Promise<void>;
    readonly info: (message: string) => void;
    readonly warn: (message: string) => void;
    /** False when a revert added the KMS key back although the template does not declare it. */
    readonly declaresKmsKey: boolean;
  }
): Promise<T> {
  if (!MEASURED_LOCATIONS.has(resourceType) || !leavesCustomSecret(patch)) return send(patch);
  const what = `waiting to re-send the update of ${options.logicalId}`;
  const waitOrStop = async (ms: number, refusal: unknown): Promise<void> => {
    throwIfDeadlineExpired(refusal);
    if (!(await waitUnlessInterrupted(options.sleep, ms, what))) {
      // The refusal itself would make the re-sends around this one send again.
      throw Object.assign(new InterruptedWaitError(what), { cause: refusal });
    }
  };
  for (;;) {
    // Also set when a re-send around this one enters again: none of them looks for Ctrl-C.
    const refusal = lastRefusals.get(options.owner);
    if (refusal !== undefined) await waitOrStop(0, refusal);
    throwIfDeadlineExpired(refusal);
    try {
      return await send(patch);
    } catch (error) {
      lastRefusals.set(options.owner, error);
      if (!nameHeld(error)) throw error;
      const used = resendsUsed.get(options.owner) ?? 0;
      const delay = SECRET_RESEND_DELAYS_MS[used];
      const withoutKey = patch.filter((op) => op.path !== '/CmkSecretConfig');
      if (
        delay === undefined &&
        !options.declaresKmsKey &&
        withoutKey.length < patch.length &&
        !sentWithoutKey.has(options.owner)
      ) {
        // The key may be gone since the template dropped it: the declared secret still goes back.
        await waitOrStop(0, error);
        throwIfDeadlineExpired(error);
        const event = await send(withoutKey).catch(async (last: unknown) => {
          lastRefusals.set(options.owner, last);
          // The name is held for good; another refusal is for the re-sends around this one.
          if (nameHeld(last)) {
            sentWithoutKey.add(options.owner);
            await waitOrStop(0, last);
          }
          throw last;
        });
        options.warn(
          safeMsg`  ${options.logicalId}: DataSync could not store the secret under the KMS key it had before this ` +
            `deploy, which the template does not declare, so it is stored under the ` +
            `AWS managed key. Declare CmkSecretConfig with a usable key to encrypt it with your own.`
        );
        return event;
      }
      if (delay === undefined || enclosingDeadlineRemainingMs() <= delay) {
        await waitOrStop(0, error);
        throw error;
      }
      resendsUsed.set(options.owner, used + 1);
      options.info(
        safeMsg`  ${options.logicalId}: DataSync cannot write its secret yet, as Secrets Manager may still ` +
          `hold the previous one; re-sending the update after a wait`
      );
      await waitOrStop(delay, error);
    }
  }
}
