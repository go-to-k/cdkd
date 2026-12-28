import { displayPhysicalId } from '../../provisioning/secret-physical-id.js';
import { recordedIdentityId } from '../../provisioning/recorded-identity.js';
import { RESOURCE_NOT_FOUND } from '../../types/resource.js';
import type { ResourceState } from '../../types/state.js';
import { cdkdRemedy } from '../../utils/pasteable-command.js';
import { CdkdError } from '../../utils/error-handler.js';
import type { MaskerFn } from '../../provisioning/masked-retry-logger.js';
import { withGuardReadRetry } from '../guard-read-retry.js';
import { replacementCreateAdoptsName } from '../replacement-name-holder.js';
import {
  isSameIdentityValue,
  SURVIVOR_IDENTITY_ATTRIBUTES,
} from '../recorded-identity-attributes.js';
import { withPrintingSecrets } from '../resource-secrets-scope.js';
import { markNonRetryable } from '../retryable-errors.js';
import type { RecordedSecretValues } from '../secret-redaction.js';
import {
  ownRemedyError,
  refusalLogicalId,
  refusalPhysicalId,
  refusalResourceType,
  rerunRollbackPhrase,
} from './messages.js';
import type { FailedOperation, RollbackExecutorContext } from './types.js';

export const RECREATED_COPY_READ_TIMEOUT_MS = 30_000;

/**
 * `restored`: AWS holds the copy the record's saved identity names, not the deleted old one;
 * `held`: neither, so a create cannot take the name; `create`: anything else sends it as before.
 */
export type RecreatedCopyVerdict = 'restored' | 'held' | 'create';

export interface RecreatedCopyScope {
  op: FailedOperation;
  record: ResourceState | undefined;
  ctx: Pick<RollbackExecutorContext, 'providerRegistry' | 'region' | 'logOnlyNeedlesFor'>;
  secrets: RecordedSecretValues;
  isInterrupted?: (() => boolean) | undefined;
}

/**
 * Before a re-create that can return the old physical id: a kill or a lost write after an earlier
 * run's create leaves no stamp. Only an identity AWS mints per copy tells that copy from the deleted
 * old one; without one the create is sent, and a held name refuses it as before.
 */
export async function readRecreatedCopy(
  s: RecreatedCopyScope,
  timeoutMs: number = RECREATED_COPY_READ_TIMEOUT_MS
): Promise<RecreatedCopyVerdict> {
  const { op, record } = s;
  const prev = op.previousState;
  const oldType = prev?.resourceType;
  const id = op.physicalId;
  if (prev === undefined || typeof oldType !== 'string' || typeof id !== 'string' || id === '') {
    return 'create';
  }
  if (!Object.hasOwn(SURVIVOR_IDENTITY_ATTRIBUTES, oldType)) return 'create';
  if (record === undefined || record.physicalId !== id || record.resourceType !== oldType) {
    return 'create';
  }
  const old = recordedIdentityId(oldType, { recordedAttributes: prev.attributes })?.value;
  if (old === undefined) return 'create';
  const saved = recordedIdentityId(oldType, { recordedAttributes: record.attributes })?.value;
  if (s.isInterrupted?.() === true) return 'create';
  const live = await readLiveIdentity(s, oldType, id, timeoutMs);
  if (live === undefined || isSameIdentityValue(old, live)) return 'create';
  // Only a journal saying the failed create left no copy here lets the record's identity, which
  // differs from the old copy's, be the re-create's.
  if (op.forwardCopyLeft === false && saved !== undefined && isSameIdentityValue(saved, live)) {
    return 'restored';
  }
  // A create adopting an identical holder behaves as before: it takes this copy or refuses another.
  return replacementCreateAdoptsName(oldType, prev.provisionedBy) ? 'create' : 'held';
}

/** Whether a re-run's read can recognise this op's re-created copy without its stamp. */
export function recreatedCopyRecognisable(op: FailedOperation): boolean {
  const prev = op.previousState;
  return (
    op.forwardCopyLeft === false &&
    prev !== undefined &&
    Object.hasOwn(SURVIVOR_IDENTITY_ATTRIBUTES, prev.resourceType) &&
    recordedIdentityId(prev.resourceType, { recordedAttributes: prev.attributes }) !== undefined
  );
}

/** Use the type's provider, not the record's route: Cloud Control's has no resourceIdentity. */
async function readLiveIdentity(
  s: RecreatedCopyScope,
  oldType: string,
  physicalId: string,
  timeoutMs: number
): Promise<string | undefined> {
  const done = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const read = async (): Promise<string | undefined> => {
    try {
      const provider = s.ctx.providerRegistry.getProvider(oldType);
      if (typeof provider.resourceIdentity !== 'function') return undefined;
      const identity = provider.resourceIdentity.bind(provider);
      const deployBag = s.ctx.logOnlyNeedlesFor?.(s.op.logicalId);
      const send = (): Promise<unknown> =>
        withGuardReadRetry(
          () => identity(physicalId, oldType, { expectedRegion: s.ctx.region }),
          oldType,
          { signal: done.signal, silent: true }
        );
      const answer = await withPrintingSecrets(s.secrets, () =>
        deployBag === undefined ? send() : withPrintingSecrets(deployBag, send)
      );
      return answer === RESOURCE_NOT_FOUND || typeof answer !== 'string' || answer === ''
        ? undefined
        : answer;
    } catch {
      return undefined;
    }
  };
  try {
    return await Promise.race([
      read(),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), timeoutMs);
      }),
    ]);
  } finally {
    done.abort();
    clearTimeout(timer);
  }
}

export function recreatedCopyHeldRefusal(
  s: Pick<RecreatedCopyScope, 'op'> & {
    ctx: Pick<RollbackExecutorContext, 'nestedChildStack'>;
    mask: MaskerFn;
  }
): Error {
  const { op, mask } = s;
  const oldType = op.previousState?.resourceType ?? op.resourceType;
  const key = SURVIVOR_IDENTITY_ATTRIBUTES[oldType] ?? 'identity';
  const shownId = refusalPhysicalId(mask(String(displayPhysicalId(oldType, op.physicalId))));
  const rerun = rerunRollbackPhrase(s.ctx, cdkdRemedy('cdkd rollback'));
  return ownRemedyError(
    markNonRetryable(
      new CdkdError(
        `Cannot re-create ${refusalLogicalId(op.logicalId)} (${refusalResourceType(oldType)}) ` +
          `under its old id (${shownId}): AWS already holds a resource there whose ${key} is not ` +
          `the deleted old resource's, and cdkd cannot prove a rollback re-created it: it may be ` +
          `the copy the failed deploy's create left, one an interrupted rollback created before ` +
          `its state was saved, or another owner's. A create ` +
          `cannot take that id while it exists, so nothing was sent and the journal is kept. If ` +
          `that resource is not in use, delete it and re-run ${rerun}, which ` +
          `creates it again; if it is another owner's, free the name first.`,
        'ROLLBACK_RECREATE_ID_HELD'
      )
    )
  );
}
