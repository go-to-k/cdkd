import {
  enclosingDeadlineRemainingMs,
  throwIfDeadlineExpired,
} from '../../deployment/resource-deadline.js';
import { safeMsg } from '../../utils/display-safe.js';
import type { JsonPatchOp } from '../json-patch-generator.js';
import { waitUnlessInterrupted } from './handler-settle.js';

const MEASURED_LOCATIONS: ReadonlySet<string> = new Set([
  'AWS::DataSync::LocationAzureBlob',
  'AWS::DataSync::LocationFSxWindows',
  'AWS::DataSync::LocationObjectStorage',
]);

/**
 * DataSync refuses CustomSecretConfig while the read model still carries CmkSecretConfig, and
 * Cloud Control refuses to remove the block, whose SecretArn is read-only. Removing its one
 * writable member drops the block (measured in go-to-k/cdkd#8907).
 */
export async function withDataSyncSecretMove(
  resourceType: string,
  patch: JsonPatchOp[],
  desired: Readonly<Record<string, unknown>>,
  readLive: (purpose: string) => Promise<Record<string, unknown> | undefined>
): Promise<JsonPatchOp[]> {
  if (!MEASURED_LOCATIONS.has(resourceType)) return patch;
  if (desired['CmkSecretConfig'] !== undefined) return patch;
  if (desired['CustomSecretConfig'] === undefined) return patch;
  const rest = patch.filter((op) => op.path !== '/CmkSecretConfig');
  if (rest.length === patch.length && !rest.some((op) => op.path === '/CustomSecretConfig')) {
    return patch;
  }
  const held = (await readLive('drop the secret DataSync manages'))?.['CmkSecretConfig'];
  if (typeof held !== 'object' || held === null || !Object.hasOwn(held, 'KmsKeyArn')) return rest;
  return [{ op: 'remove', path: '/CmkSecretConfig/KmsKeyArn' }, ...rest];
}

const SECRET_NAME_HELD = /Unable to write secret in Secrets Manager/i;

/** Measured: the write is refused for 12 to 31 seconds after the previous secret went away. */
export const SECRET_RESEND_DELAYS_MS: readonly number[] = [5_000, 10_000, 15_000, 30_000];

/**
 * Leaving a customer-managed secret stores a new one under the name of the secret DataSync deleted
 * when it moved there, which a rollback reaches before that deletion settled. The refusal changes
 * nothing, so the same patch goes out again.
 */
export async function resendWhileSecretNameHeld<T>(
  resourceType: string,
  patch: readonly JsonPatchOp[],
  send: () => Promise<T>,
  options: {
    readonly logicalId: string;
    readonly sleep: (ms: number) => Promise<void>;
    readonly info: (message: string) => void;
  }
): Promise<T> {
  const leaves =
    MEASURED_LOCATIONS.has(resourceType) &&
    patch.some((op) => op.op === 'remove' && op.path === '/CustomSecretConfig');
  for (let resend = 0; ; resend++) {
    try {
      return await send();
    } catch (error) {
      const delay = SECRET_RESEND_DELAYS_MS[resend];
      if (
        !leaves ||
        delay === undefined ||
        !(error instanceof Error && SECRET_NAME_HELD.test(error.message)) ||
        enclosingDeadlineRemainingMs() <= delay
      ) {
        throw error;
      }
      options.info(
        safeMsg`  ${options.logicalId}: Secrets Manager still holds the previous DataSync secret; ` +
          `re-sending the update after a wait`
      );
      const waited = await waitUnlessInterrupted(
        options.sleep,
        delay,
        `waiting to re-send the update of ${options.logicalId}`
      );
      if (!waited) throw error;
      throwIfDeadlineExpired(error);
    }
  }
}
