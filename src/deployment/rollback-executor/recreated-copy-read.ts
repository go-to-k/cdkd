import { displayPhysicalId } from '../../provisioning/secret-physical-id.js';
import { recordedIdentityId } from '../../provisioning/recorded-identity.js';
import { RESOURCE_NOT_FOUND, type ResourceProvider } from '../../types/resource.js';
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
import { carriesRecreateMarker, recreateMarkerOf } from './recreate-marker.js';
import type { FailedOperation, RollbackExecutorContext } from './types.js';

export const RECREATED_COPY_READ_TIMEOUT_MS = 30_000;

/**
 * `restored`: AWS holds the copy the record's saved identity names, not the deleted old one;
 * `marked`: a copy carrying this op's own re-create tag, which no saved record describes yet;
 * `held`: neither, so a create cannot take the name; `create`: anything else sends it as before.
 */
export type RecreatedCopyVerdict = 'restored' | 'marked' | 'held' | 'create';

export interface RecreatedCopyRead {
  verdict: RecreatedCopyVerdict;
  /** What AWS answered as the live copy's identity, for a type that has one. */
  identity?: string | undefined;
}

export interface RecreatedCopyScope {
  op: FailedOperation;
  record: ResourceState | undefined;
  ctx: Pick<RollbackExecutorContext, 'providerRegistry' | 'region' | 'logOnlyNeedlesFor'>;
  secrets: RecordedSecretValues;
  isInterrupted?: (() => boolean) | undefined;
}

/**
 * Before a re-create that can return the old physical id: a kill or a lost write after an earlier
 * run's create leaves no stamp. Only an identity AWS mints per copy, or the tag the re-create
 * carried, tells that copy from the deleted old one; without either the create is sent, and a held
 * name refuses it as before.
 */
export async function readRecreatedCopy(
  s: RecreatedCopyScope,
  timeoutMs: number = RECREATED_COPY_READ_TIMEOUT_MS
): Promise<RecreatedCopyRead> {
  const { op, record } = s;
  const prev = op.previousState;
  const oldType = prev?.resourceType;
  const id = op.physicalId;
  if (prev === undefined || typeof oldType !== 'string' || typeof id !== 'string' || id === '') {
    return { verdict: 'create' };
  }
  if (record === undefined || record.physicalId !== id || record.resourceType !== oldType) {
    return { verdict: 'create' };
  }
  const token = recreateMarkerOf(op, oldType, prev.provisionedBy);
  const old = copyIdentityOf(oldType, prev.attributes);
  if ((old === undefined && token === undefined) || s.isInterrupted?.() === true) {
    return { verdict: 'create' };
  }
  if (old === undefined) {
    if (!(await readMarker(s, oldType, id, token!, timeoutMs))) return { verdict: 'create' };
    const identity = Object.hasOwn(SURVIVOR_IDENTITY_ATTRIBUTES, oldType)
      ? await readLiveIdentity(s, oldType, id, timeoutMs)
      : undefined;
    return { verdict: 'marked', identity };
  }
  const saved = copyIdentityOf(oldType, record.attributes);
  const live = await readLiveIdentity(s, oldType, id, timeoutMs);
  if (live === undefined || isSameIdentityValue(old, live)) return { verdict: 'create' };
  // Only a journal saying the failed create left no copy here lets the record's identity, which
  // differs from the old copy's, be the re-create's.
  if (op.forwardCopyLeft === false && saved !== undefined && isSameIdentityValue(saved, live)) {
    return { verdict: 'restored', identity: live };
  }
  if (token !== undefined && (await readMarker(s, oldType, id, token, timeoutMs))) {
    return { verdict: 'marked', identity: live };
  }
  // A create adopting an identical holder behaves as before: it takes this copy or refuses another.
  const adopts = replacementCreateAdoptsName(oldType, prev.provisionedBy);
  return { verdict: adopts ? 'create' : 'held', identity: live };
}

/** The recorded identity a re-run tells one copy at an id from another by; most types have none. */
export function copyIdentityOf(
  resourceType: string,
  recordedAttributes: Record<string, unknown> | undefined
): string | undefined {
  return Object.hasOwn(SURVIVOR_IDENTITY_ATTRIBUTES, resourceType)
    ? recordedIdentityId(resourceType, { recordedAttributes })?.value
    : undefined;
}

/** Whether the copy at `physicalId` still carries `token`; an unanswered read says no. */
export async function readMarker(
  s: Omit<RecreatedCopyScope, 'record'>,
  resourceType: string,
  physicalId: string,
  token: string,
  timeoutMs: number = RECREATED_COPY_READ_TIMEOUT_MS
): Promise<boolean> {
  const target = { physicalId, logicalId: s.op.logicalId, resourceType };
  const answer = await boundedRead(s, resourceType, timeoutMs, (provider, signal) =>
    carriesRecreateMarker(provider, target, token, signal)
  );
  return answer === true;
}

/** Use the type's provider, not the record's route: Cloud Control's has no resourceIdentity. */
async function readLiveIdentity(
  s: RecreatedCopyScope,
  oldType: string,
  physicalId: string,
  timeoutMs: number
): Promise<string | undefined> {
  const answer = await boundedRead(s, oldType, timeoutMs, async (provider, signal) => {
    if (typeof provider.resourceIdentity !== 'function') return undefined;
    const identity = provider.resourceIdentity.bind(provider);
    return await withGuardReadRetry(
      () => identity(physicalId, oldType, { expectedRegion: s.ctx.region }),
      oldType,
      { signal, silent: true }
    );
  });
  return answer === RESOURCE_NOT_FOUND || typeof answer !== 'string' || answer === ''
    ? undefined
    : answer;
}

/**
 * The identity AWS answers now for the copy `record` names, by the type's SDK provider;
 * undefined when it is gone, the type has no reader, or no answer came in time.
 */
export async function readCopyIdentity(
  ctx: RecreatedCopyScope['ctx'],
  record: Pick<ResourceState, 'resourceType' | 'physicalId'>,
  logicalId: string,
  timeoutMs: number = RECREATED_COPY_READ_TIMEOUT_MS
): Promise<string | undefined> {
  const { resourceType, physicalId } = record;
  const s = {
    op: { logicalId } as FailedOperation,
    ctx,
    secrets: new Map() as RecordedSecretValues,
  };
  const answer = await boundedRead(s, resourceType, timeoutMs, async (provider, signal) => {
    // A survivor type's identity is its recorded attribute, which `resourceIdentity` answers.
    const context = { expectedRegion: ctx.region, signal };
    const read = Object.hasOwn(SURVIVOR_IDENTITY_ATTRIBUTES, resourceType)
      ? provider.resourceIdentity?.bind(provider)
      : provider.recreatedCopyIdentity?.bind(provider);
    if (read === undefined) return undefined;
    return await withGuardReadRetry(
      () => read(physicalId, resourceType, context),
      resourceType,
      { signal, silent: true }
    );
  });
  return answer === RESOURCE_NOT_FOUND || typeof answer !== 'string' || answer === ''
    ? undefined
    : answer;
}

/** `undefined` for a read that failed or did not answer in time. */
async function boundedRead(
  s: Omit<RecreatedCopyScope, 'record'>,
  resourceType: string,
  timeoutMs: number,
  ask: (provider: ResourceProvider, signal: AbortSignal) => Promise<unknown>
): Promise<unknown> {
  const done = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const read = async (): Promise<unknown> => {
    try {
      const provider = s.ctx.providerRegistry.getProvider(resourceType);
      const deployBag = s.ctx.logOnlyNeedlesFor?.(s.op.logicalId);
      const send = (): Promise<unknown> => ask(provider, done.signal);
      return await withPrintingSecrets(s.secrets, () =>
        deployBag === undefined ? send() : withPrintingSecrets(deployBag, send)
      );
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
