import {
  DescribeRepositoriesCommand,
  GetLifecyclePolicyCommand,
  GetRepositoryPolicyCommand,
  ListTagsForResourceCommand,
  LifecyclePolicyNotFoundException,
  RepositoryNotFoundException,
  RepositoryPolicyNotFoundException,
} from '@aws-sdk/client-ecr';
import type { ECRProvider } from '../ecr-provider.js';
import { normalizeAwsTagsToCfn } from '../../import-helpers.js';
import {
  RESOURCE_NOT_FOUND,
  type ReadCurrentStateContext,
  type ResourceNotFound,
} from '../../../types/resource.js';
import {
  declaredMemberDocument,
  type MemberRead,
  memberReadFailure,
  policyDocumentMatchesDeclared,
  settleDeclaredMember,
  warnUnsettledMember,
} from '../../settle-after-own-write.js';

const REPOSITORY_TYPE = 'AWS::ECR::Repository';

function toCfnTagMutabilityExclusionFilters(
  sdk: Array<{ filterType?: string; filter?: string }> | undefined
): Array<Record<string, unknown>> | undefined {
  if (!sdk || sdk.length === 0) return undefined;
  // Omit undefined-valued keys: S3 drops them from observedProperties, so a later read would
  // report phantom drift.
  return sdk.map((f) => ({
    ...(f.filterType !== undefined && {
      ImageTagMutabilityExclusionFilterType: f.filterType,
    }),
    ...(f.filter !== undefined && { ImageTagMutabilityExclusionFilterValue: f.filter }),
  }));
}

async function readRepositoryPolicy(
  this: ECRProvider,
  repositoryName: string
): Promise<MemberRead<unknown>> {
  let policyText: string | undefined;
  try {
    policyText = (await this.getClient().send(new GetRepositoryPolicyCommand({ repositoryName })))
      .policyText;
  } catch (err) {
    if (err instanceof RepositoryPolicyNotFoundException) return 'absent';
    throw err;
  }
  if (!policyText) return 'absent';
  try {
    return { value: JSON.parse(policyText) as unknown };
  } catch {
    return { value: policyText };
  }
}

/** Read the policy only when declared: Lambda can write one itself, which `--revert` would undo. */
async function readPolicyMember(
  this: ECRProvider,
  repositoryName: string,
  logicalId: string,
  properties: Record<string, unknown> | undefined,
  context: ReadCurrentStateContext | undefined
): Promise<{ value: unknown } | undefined> {
  const declared = declaredMemberDocument(properties?.['RepositoryPolicyText']);
  if (declared === undefined) return undefined;
  if (context?.afterOwnWrite !== true) {
    const read = await readRepositoryPolicy.call(this, repositoryName);
    return typeof read === 'object' ? read : undefined;
  }
  let firstError: unknown;
  let first: MemberRead<unknown>;
  try {
    first = await readRepositoryPolicy.call(this, repositoryName);
  } catch (err) {
    if (err instanceof RepositoryNotFoundException) throw err;
    firstError = err;
    first = memberReadFailure(err);
  }
  const settled = await settleDeclaredMember(
    first,
    () => readRepositoryPolicy.call(this, repositoryName),
    (document) => policyDocumentMatchesDeclared(document, declared),
    declared,
    this.ownWriteRereadDelaysMs,
    () => warnUnsettledMember(this.logger, logicalId, REPOSITORY_TYPE, 'RepositoryPolicyText')
  );
  if (settled === 'failed' || settled === 'refused') throw firstError;
  return typeof settled === 'object' ? settled : undefined;
}

type Settled<T> = { ok: true; value: T } | { ok: false; error: unknown };

function settle<T>(promise: Promise<T>): Promise<Settled<T>> {
  return promise.then(
    (value): Settled<T> => ({ ok: true, value }),
    (error: unknown): Settled<T> => ({ ok: false, error })
  );
}

const READBACK_KEYS = [
  'EncryptionConfiguration',
  'ImageScanningConfiguration',
  'ImageTagMutability',
  'ImageTagMutabilityExclusionFilters',
  'LifecyclePolicy',
  'RepositoryName',
  'Tags',
] as const;

export function getDriftReadbackKeys(): string[] {
  return [...READBACK_KEYS];
}

/**
 * Reads run concurrently: a RepositoryNotFoundException from any of them wins over another's
 * throttle or denial.
 */
export async function readCurrentState(
  this: ECRProvider,
  physicalId: string,
  logicalId: string,
  properties?: Record<string, unknown>,
  context?: ReadCurrentStateContext
): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
  let repo: {
    repositories?: Array<{
      repositoryName?: string;
      repositoryArn?: string;
      imageTagMutability?: string;
      imageTagMutabilityExclusionFilters?: Array<{ filterType?: string; filter?: string }>;
      imageScanningConfiguration?: { scanOnPush?: boolean };
      encryptionConfiguration?: { encryptionType?: string; kmsKey?: string };
    }>;
  };
  try {
    repo = (await this.getClient().send(
      new DescribeRepositoriesCommand({ repositoryNames: [physicalId] })
    )) as unknown as typeof repo;
  } catch (err) {
    if (err instanceof RepositoryNotFoundException) return RESOURCE_NOT_FOUND;
    throw err;
  }
  const r = repo.repositories?.[0];
  if (!r) return RESOURCE_NOT_FOUND;

  const result: Record<string, unknown> = {};
  if (r.repositoryName !== undefined) result['RepositoryName'] = r.repositoryName;
  if (r.imageTagMutability !== undefined) result['ImageTagMutability'] = r.imageTagMutability;
  const cfnExclusionFilters = toCfnTagMutabilityExclusionFilters(
    r.imageTagMutabilityExclusionFilters
  );
  if (cfnExclusionFilters) {
    result['ImageTagMutabilityExclusionFilters'] = cfnExclusionFilters;
  }
  result['ImageScanningConfiguration'] = {
    ScanOnPush: r.imageScanningConfiguration?.scanOnPush ?? false,
  };
  {
    const encType = r.encryptionConfiguration?.encryptionType ?? 'AES256';
    const enc: Record<string, unknown> = { EncryptionType: encType };
    if (encType === 'KMS' && r.encryptionConfiguration?.kmsKey) {
      enc['KmsKey'] = r.encryptionConfiguration.kmsKey;
    }
    result['EncryptionConfiguration'] = enc;
  }

  const client = this.getClient();
  const readLifecycle = async (): Promise<string | undefined> => {
    try {
      return (await client.send(new GetLifecyclePolicyCommand({ repositoryName: physicalId })))
        .lifecyclePolicyText;
    } catch (err) {
      if (err instanceof LifecyclePolicyNotFoundException) return undefined;
      throw err;
    }
  };
  const arn = r.repositoryArn;
  const readTags = async (): Promise<Array<{ Key: string; Value: string }> | undefined> =>
    arn === undefined || arn === ''
      ? undefined
      : normalizeAwsTagsToCfn(
          (await client.send(new ListTagsForResourceCommand({ resourceArn: arn }))).tags
        );
  const [lifecycle, policy, tags] = await Promise.all([
    settle(readLifecycle()),
    settle(readPolicyMember.call(this, physicalId, logicalId, properties, context)),
    settle(readTags()),
  ]);
  const reads = [lifecycle, policy, tags];
  if (reads.some((s) => !s.ok && s.error instanceof RepositoryNotFoundException)) {
    return RESOURCE_NOT_FOUND;
  }
  for (const s of reads) if (!s.ok) throw s.error;

  if (lifecycle.ok && lifecycle.value) {
    result['LifecyclePolicy'] = { LifecyclePolicyText: lifecycle.value };
  }
  if (policy.ok && policy.value !== undefined) {
    result['RepositoryPolicyText'] = policy.value.value;
  }
  if (tags.ok && tags.value !== undefined) result['Tags'] = tags.value;
  return result;
}
