/**
 * A name id can be reused by an untracked resource. Only type-import journaled-orphans.ts: it
 * imports this module at runtime.
 */
import { RESOURCE_NOT_FOUND, type ResourceNotFound } from '../../types/resource.js';
import type { ProviderRegistry } from '../../provisioning/provider-registry.js';
import type { ResourceState } from '../../types/state.js';
import { isCustomResourceType } from '../../provisioning/custom-resource-secure-references.js';
import { samePhysicalId } from '../replacement-name-holder/name-keys.js';
import type { ForeignHolding } from './journaled-orphans.js';
import type { FailedOperation, RollbackExecutorContext } from './types.js';
import {
  idHidesMintedId,
  mintedIdPart,
  sdkMintedIdsDiffer,
  sdkPhysicalIdIsMinted,
} from '../physical-id-classes.js';
import { backoffSleep, guardReadRetryDelays, withGuardReadRetry } from '../guard-read-retry.js';

/**
 * Minted id, but the create can answer with one that already existed, so the id does not prove this
 * stack made it.
 */
export const CREATE_MAY_RETURN_EXISTING: Readonly<Record<string, string>> = {
  'AWS::SNS::Subscription': 'Subscribe returns the subscription the endpoint already has',
  'AWS::EC2::SubnetRouteTableAssociation':
    'AssociateRouteTable returns the association the pair already has',
};

/** A template can declare the create's idempotency token, and AWS then answers with its first holder. */
export const DECLARED_CREATE_TOKEN: Readonly<Record<string, string>> = {
  'AWS::BedrockAgentCore::Runtime': 'ClientToken',
};

/**
 * Only types whose delete itself compares live content with what was created and clears just a
 * match.
 */
export const CONTENT_COMPARED_DELETE_TYPES: ReadonlySet<string> = new Set([
  'AWS::SQS::QueuePolicy',
  'AWS::SNS::TopicPolicy',
]);

/** Synthetic physical ids: the delete acts on the child stack's own state record. */
export const CDKD_NAMESPACE_ID_TYPES: ReadonlySet<string> = new Set(['AWS::CloudFormation::Stack']);

type CreatedIdOp = Pick<
  FailedOperation,
  | 'resourceType'
  | 'physicalId'
  | 'provisionedBy'
  | 'createdIdentifierUnique'
  | 'attemptedProperties'
>;

function mintedIdIsProof(resourceType: string, physicalId: string | undefined): boolean {
  return (
    physicalId !== undefined &&
    sdkPhysicalIdIsMinted(resourceType, physicalId) &&
    !Object.hasOwn(CREATE_MAY_RETURN_EXISTING, resourceType)
  );
}

export function createMayReturnTokenHolder(op: CreatedIdOp): boolean {
  if (!Object.hasOwn(DECLARED_CREATE_TOKEN, op.resourceType)) return false;
  const sent = op.attemptedProperties;
  return sent === undefined || Object.hasOwn(sent, DECLARED_CREATE_TOKEN[op.resourceType]!);
}

/** Whether the id alone names the resource the failed create made, and no later one. */
export function createdIdIsProof(op: CreatedIdOp): boolean {
  if (createMayReturnTokenHolder(op)) return false;
  return op.provisionedBy === 'cc-api'
    ? op.createdIdentifierUnique === true
    : mintedIdIsProof(op.resourceType, op.physicalId);
}

export function orphanDeleteNeedsIdentity(
  resourceType: string,
  physicalId: string | undefined
): boolean {
  return (
    !mintedIdIsProof(resourceType, physicalId) &&
    !CONTENT_COMPARED_DELETE_TYPES.has(resourceType) &&
    !CDKD_NAMESPACE_ID_TYPES.has(resourceType) &&
    // The id is only what its own handler is told to delete.
    !isCustomResourceType(resourceType)
  );
}

export function orphanNeedsIdentity(op: CreatedIdOp): boolean {
  if (op.provisionedBy === 'cc-api' || createMayReturnTokenHolder(op)) return !createdIdIsProof(op);
  return orphanDeleteNeedsIdentity(op.resourceType, op.physicalId);
}

/** SDK clients set no request timeout, and a hung read would hold back the journal write. */
export const RESOURCE_IDENTITY_TIMEOUT_MS = 10_000;

export async function readResourceIdentity(
  providerRegistry: Pick<ProviderRegistry, 'getProviderFor'>,
  target: {
    resourceType: string;
    physicalId: string;
    provisionedBy?: 'sdk' | 'cc-api' | undefined;
  },
  region: string,
  timeoutMs: number = RESOURCE_IDENTITY_TIMEOUT_MS
): Promise<string | ResourceNotFound | undefined> {
  return withReadBound(
    (signal) => askResourceIdentity(providerRegistry, target, region, signal),
    timeoutMs
  );
}

async function withReadBound<T>(
  read: (signal: AbortSignal) => Promise<T | undefined>,
  timeoutMs: number
): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), timeoutMs);
  });
  const done = new AbortController();
  try {
    return await Promise.race([read(done.signal), timedOut]);
  } finally {
    done.abort();
    clearTimeout(timer);
  }
}

export const ORPHAN_ABSENCE_CONFIRM_MS = 2_000;

export async function readOrphanAbsence(
  providerRegistry: Pick<ProviderRegistry, 'getProviderFor'>,
  target: {
    resourceType: string;
    physicalId: string;
    provisionedBy?: 'sdk' | 'cc-api' | undefined;
  },
  region: string,
  timeoutMs: number = RESOURCE_IDENTITY_TIMEOUT_MS
): Promise<ResourceNotFound | undefined> {
  return withReadBound(async (signal) => {
    try {
      const route = target.provisionedBy === 'cc-api' ? 'cc-api' : 'sdk';
      const routed = providerRegistry.getProviderFor({
        resourceType: target.resourceType,
        provisionedBy: target.provisionedBy,
      });
      if (routed.provisionedBy !== route) return undefined;
      const provider = routed.provider;
      if (typeof provider.readResourceAbsence !== 'function') return undefined;
      const read = provider.readResourceAbsence.bind(provider);
      const ask = () =>
        withGuardReadRetry(
          () => read(target.physicalId, target.resourceType, { expectedRegion: region }),
          target.resourceType,
          { signal }
        );
      if ((await ask()) !== true) return undefined;
      // Eventual consistency can report a just-created id as not found, so confirm with a second
      // read.
      const sleep = guardReadRetryDelays.sleep ?? ((ms: number) => backoffSleep(ms, signal));
      await sleep(ORPHAN_ABSENCE_CONFIRM_MS);
      if (signal.aborted) return undefined;
      return (await ask()) === true ? RESOURCE_NOT_FOUND : undefined;
    } catch {
      return undefined;
    }
  }, timeoutMs);
}

async function askResourceIdentity(
  providerRegistry: Pick<ProviderRegistry, 'getProviderFor'>,
  target: {
    resourceType: string;
    physicalId: string;
    provisionedBy?: 'sdk' | 'cc-api' | undefined;
  },
  region: string,
  signal: AbortSignal
): Promise<string | ResourceNotFound | undefined> {
  try {
    const { provider } = providerRegistry.getProviderFor({
      resourceType: target.resourceType,
      provisionedBy: target.provisionedBy,
    });
    if (typeof provider.resourceIdentity !== 'function') return undefined;
    const read = provider.resourceIdentity.bind(provider);
    const identity = await withGuardReadRetry(
      () => read(target.physicalId, target.resourceType, { expectedRegion: region }),
      target.resourceType,
      { signal }
    );
    if (identity === RESOURCE_NOT_FOUND) return RESOURCE_NOT_FOUND;
    return typeof identity === 'string' && identity !== '' ? identity : undefined;
  } catch {
    return undefined;
  }
}

export async function createdResourceStillThere(
  op: FailedOperation,
  ctx: Pick<RollbackExecutorContext, 'providerRegistry' | 'region'>
): Promise<'proven' | 'mismatch' | 'gone' | 'unproven'> {
  if (op.deletionPolicy === 'Retain') return 'proven';
  if (!orphanNeedsIdentity(op)) return 'proven';
  const physicalId = op.physicalId;
  if (!physicalId) return 'unproven';
  const live = await readResourceIdentity(
    ctx.providerRegistry,
    { resourceType: op.resourceType, physicalId, provisionedBy: op.provisionedBy },
    ctx.region
  );
  if (live === RESOURCE_NOT_FOUND) return 'gone';
  if (live === undefined) {
    const absent = await readOrphanAbsence(
      ctx.providerRegistry,
      { resourceType: op.resourceType, physicalId, provisionedBy: op.provisionedBy },
      ctx.region
    );
    if (absent === RESOURCE_NOT_FOUND) return 'gone';
  }
  const journaled = op.createdResourceIdentity;
  if (typeof journaled !== 'string' || journaled === '' || typeof live !== 'string') {
    return 'unproven';
  }
  return live === journaled ? 'proven' : 'mismatch';
}

export async function askForeignHolder(
  foreignHolder: (resourceType: string, physicalId: string) => Promise<ForeignHolding>,
  op: Pick<FailedOperation, 'resourceType'> & { physicalId: string }
): Promise<ForeignHolding> {
  if (isCustomResourceType(op.resourceType)) return undefined;
  try {
    return await foreignHolder(op.resourceType, op.physicalId);
  } catch {
    return { kind: 'unreadable', what: "the other stacks' state records (the scan failed)" };
  }
}

/** cdkd cannot delete these on their own, so calling one a second resource only drops its entry. */
const NO_OWN_DELETE_TYPES: ReadonlySet<string> = new Set([
  'AWS::EMR::InstanceGroupConfig',
  'AWS::EMR::InstanceFleetConfig',
]);

/** For a type whose provider cannot compare: whether the record is proven another resource. */
export function mintedRecordDiffers(op: CreatedIdOp, record: ResourceState): boolean {
  return (
    op.provisionedBy !== 'cc-api' &&
    record.provisionedBy !== 'cc-api' &&
    op.physicalId !== undefined &&
    !NO_OWN_DELETE_TYPES.has(op.resourceType) &&
    sdkMintedIdsDiffer(op.resourceType, op.physicalId, record.physicalId)
  );
}

/** `samePhysicalId`, where an ARN and its bare AWS-assigned id are also one resource. */
export function sameResourceId(resourceType: string, a: string, b: string): boolean {
  return samePhysicalId(resourceType, mintedIdPart(resourceType, a), mintedIdPart(resourceType, b));
}

export function recordHoldsId(
  record: ResourceState | undefined,
  resourceType: string,
  physicalId: string
): boolean {
  return (
    record?.resourceType === resourceType &&
    typeof record.physicalId === 'string' &&
    sameResourceId(resourceType, record.physicalId, physicalId)
  );
}

/** A record naming its resource by a KMS alias or the like: which resource it holds is unknown. */
export function recordHidesItsId(
  record: Partial<ResourceState> | undefined,
  resourceType: string
): boolean {
  return (
    record?.resourceType === resourceType &&
    typeof record.physicalId === 'string' &&
    idHidesMintedId(resourceType, record.physicalId)
  );
}
