/**
 * A name id can be reused by an untracked resource. Only type-import journaled-orphans.ts: it
 * imports this module at runtime.
 */
import { RESOURCE_NOT_FOUND, type ResourceNotFound } from '../../types/resource.js';
import type { ProviderRegistry } from '../../provisioning/provider-registry.js';
import type { ForeignHolding } from './journaled-orphans.js';
import type { FailedOperation, RollbackExecutorContext } from './types.js';
import { backoffSleep, guardReadRetryDelays, withGuardReadRetry } from '../guard-read-retry.js';

/**
 * Only never-reused AWS-generated ids; never add a name, name-built ARN or composite of reusable
 * keys.
 */
export const UNIQUE_PHYSICAL_ID_TYPES: ReadonlySet<string> = new Set([
  'AWS::EC2::VPC',
  'AWS::EC2::Subnet',
  'AWS::EC2::EIP',
  'AWS::EC2::NatGateway',
  'AWS::EC2::SecurityGroup',
  'AWS::EC2::Instance',
  'AWS::EFS::FileSystem',
  'AWS::EFS::MountTarget',
  'AWS::FSx::FileSystem',
  'AWS::KMS::Key',
  'AWS::CertificateManager::Certificate',
  'AWS::ElasticLoadBalancingV2::LoadBalancer',
  'AWS::ElasticLoadBalancingV2::TargetGroup',
  'AWS::ElasticLoadBalancingV2::Listener',
  'AWS::EMR::Cluster',
  'AWS::EMR::InstanceGroupConfig',
  'AWS::EMR::InstanceFleetConfig',
  'AWS::Cognito::UserPool',
  'AWS::Route53::HostedZone',
  'AWS::ServiceDiscovery::PrivateDnsNamespace',
  'AWS::ServiceDiscovery::PublicDnsNamespace',
  'AWS::ServiceDiscovery::HttpNamespace',
  'AWS::ServiceDiscovery::Service',
  'AWS::AppSync::GraphQLApi',
  'AWS::IAM::AccessKey',
  'AWS::Kinesis::StreamConsumer',
]);

/**
 * Only types whose delete itself compares live content with what was created and clears just a
 * match.
 */
export const CONTENT_COMPARED_DELETE_TYPES: ReadonlySet<string> = new Set([
  'AWS::SQS::QueuePolicy',
  'AWS::SNS::TopicPolicy',
]);

/**
 * `arn:cdkd-local:…:nested-stack/<parent>/<logicalId>`, whose delete acts on
 * the child stack's own state record.
 */
export const CDKD_NAMESPACE_ID_TYPES: ReadonlySet<string> = new Set(['AWS::CloudFormation::Stack']);

export function orphanDeleteNeedsIdentity(resourceType: string): boolean {
  return (
    !UNIQUE_PHYSICAL_ID_TYPES.has(resourceType) &&
    !CONTENT_COMPARED_DELETE_TYPES.has(resourceType) &&
    !CDKD_NAMESPACE_ID_TYPES.has(resourceType)
  );
}

export function orphanNeedsIdentity(
  op: Pick<FailedOperation, 'resourceType' | 'provisionedBy' | 'createdIdentifierUnique'>
): boolean {
  if (op.provisionedBy === 'cc-api') return op.createdIdentifierUnique !== true;
  return orphanDeleteNeedsIdentity(op.resourceType);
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
  try {
    return await foreignHolder(op.resourceType, op.physicalId);
  } catch {
    return { kind: 'unreadable', what: "the other stacks' state records (the scan failed)" };
  }
}
