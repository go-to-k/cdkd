import type { KMSProvider } from '../kms-provider.js';
import {
  DescribeKeyCommand,
  GetKeyPolicyCommand,
  GetKeyRotationStatusCommand,
  ListAliasesCommand,
  ListResourceTagsCommand,
  NotFoundException,
  UnsupportedOperationException,
} from '@aws-sdk/client-kms';
import { normalizeAwsTagsToCfn } from '../../import-helpers.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { isPendingDeletionKeyState } from './shared.js';
import {
  type ResourceImportInput,
  type ResourceImportResult,
  type ResourceNotFound,
  type ReadCurrentStateContext,
  RESOURCE_NOT_FOUND,
} from '../../../types/resource.js';
import {
  declaredMemberDocument,
  KMS_DEFAULT_KEY_POLICY_ID,
  type MemberRead,
  policyDocumentMatchesDeclared,
  memberReadFailure,
  settleDeclaredMember,
  warnUnsettledMember,
} from '../../settle-after-own-write.js';

function warnPendingDeletion(
  provider: KMSProvider,
  logicalId: string,
  keyId: string,
  deletionDate: Date | undefined
): void {
  const when =
    deletionDate instanceof Date && !Number.isNaN(deletionDate.getTime())
      ? ` on ${deletionDate.toISOString()}`
      : '';
  provider.logger.warn(
    safeMsg`KMS Key ${logicalId} (${keyId}) is scheduled for deletion${when}, so cdkd treats it as deleted, as CloudFormation does. To keep it, cancel the deletion while the key is still pending and enable the key again (KMS CancelKeyDeletion, then EnableKey).`
  );
}

async function readKeyPolicy(this: KMSProvider, keyId: string): Promise<MemberRead<unknown>> {
  const policyResp = await this.getClient().send(
    new GetKeyPolicyCommand({ KeyId: keyId, PolicyName: 'default' })
  );
  if (!policyResp.Policy) return 'failed';
  try {
    return { value: JSON.parse(policyResp.Policy) as unknown };
  } catch {
    return { value: policyResp.Policy };
  }
}

/** PutKeyPolicy is eventually consistent: re-read until the declared policy appears. */
async function settleKeyPolicy(
  this: KMSProvider,
  keyId: string,
  logicalId: string,
  first: MemberRead<unknown>,
  declared: unknown
): Promise<MemberRead<unknown>> {
  const asMember = (answer: MemberRead<unknown>): MemberRead<unknown> =>
    typeof answer === 'object' &&
    !policyDocumentMatchesDeclared(answer.value, declared) &&
    isKmsDefaultKeyPolicy(answer.value)
      ? 'absent'
      : answer;
  return settleDeclaredMember(
    asMember(first),
    async () => asMember(await readKeyPolicy.call(this, keyId)),
    (value) => policyDocumentMatchesDeclared(value, declared),
    declared,
    this.ownWriteRereadDelaysMs,
    () => warnUnsettledMember(this.logger, logicalId, 'AWS::KMS::Key', 'KeyPolicy')
  );
}

function isKmsDefaultKeyPolicy(policy: unknown): boolean {
  return (
    typeof policy === 'object' &&
    policy !== null &&
    (policy as Record<string, unknown>)['Id'] === KMS_DEFAULT_KEY_POLICY_ID
  );
}

export async function readCurrentStateKey(
  this: KMSProvider,
  physicalId: string,
  properties?: Record<string, unknown>,
  context?: ReadCurrentStateContext,
  logicalId = physicalId
): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
  let resp: {
    KeyMetadata?: {
      KeyId?: string;
      Description?: string;
      KeySpec?: string;
      KeyUsage?: string;
      Enabled?: boolean;
      MultiRegion?: boolean;
      Origin?: string;
      KeyState?: string;
      DeletionDate?: Date;
    };
  };
  try {
    resp = (await this.getClient().send(
      new DescribeKeyCommand({ KeyId: physicalId })
    )) as unknown as typeof resp;
  } catch (err) {
    if (err instanceof NotFoundException) return RESOURCE_NOT_FOUND;
    throw err;
  }
  const md = resp.KeyMetadata;
  if (!md) return undefined;
  if (isPendingDeletionKeyState(md.KeyState)) {
    warnPendingDeletion(this, logicalId, physicalId, md.DeletionDate);
    return RESOURCE_NOT_FOUND;
  }

  const result: Record<string, unknown> = {};
  result['Description'] = md.Description ?? '';
  if (md.KeySpec !== undefined) result['KeySpec'] = md.KeySpec;
  if (md.KeyUsage !== undefined) result['KeyUsage'] = md.KeyUsage;
  if (md.Enabled !== undefined) result['Enabled'] = md.Enabled;
  if (md.MultiRegion !== undefined) result['MultiRegion'] = md.MultiRegion;
  if (md.Origin !== undefined) result['Origin'] = md.Origin;

  if (md.KeyId) {
    // A failed read must throw, not omit the key: an omitted key is never compared by drift. Never
    // emit an empty {} policy.
    let keyPolicy: MemberRead<unknown>;
    let keyPolicyError: unknown;
    let keyPolicyFailed = false;
    try {
      keyPolicy = await readKeyPolicy.call(this, md.KeyId);
    } catch (err) {
      if (err instanceof NotFoundException) return RESOURCE_NOT_FOUND;
      keyPolicy = memberReadFailure(err);
      keyPolicyError = err;
      keyPolicyFailed = true;
    }
    const declared =
      context?.afterOwnWrite === true
        ? declaredMemberDocument(properties?.['KeyPolicy'])
        : undefined;
    if (declared !== undefined) {
      keyPolicy = await settleKeyPolicy.call(this, md.KeyId, logicalId, keyPolicy, declared);
    }
    if (keyPolicyFailed && (keyPolicy === 'failed' || keyPolicy === 'refused')) {
      throw keyPolicyError;
    }
    if (typeof keyPolicy === 'object') result['KeyPolicy'] = keyPolicy.value;

    const isSymmetric = md.KeySpec === undefined || md.KeySpec === 'SYMMETRIC_DEFAULT';
    if (isSymmetric) {
      try {
        const rotationResp = await this.getClient().send(
          new GetKeyRotationStatusCommand({ KeyId: md.KeyId })
        );
        result['EnableKeyRotation'] = rotationResp.KeyRotationEnabled ?? false;
        if (rotationResp.RotationPeriodInDays !== undefined) {
          result['RotationPeriodInDays'] = rotationResp.RotationPeriodInDays;
        }
      } catch (err) {
        if (err instanceof NotFoundException) return RESOURCE_NOT_FOUND;
        if (!(err instanceof UnsupportedOperationException)) throw err;
      }
    }

    try {
      const tagsResp = await this.getClient().send(
        new ListResourceTagsCommand({ KeyId: md.KeyId })
      );
      const tags = normalizeAwsTagsToCfn(tagsResp.Tags);
      result['Tags'] = tags;
    } catch (err) {
      if (err instanceof NotFoundException) return RESOURCE_NOT_FOUND;
      throw err;
    }
  }
  return result;
}

export async function readCurrentStateAlias(
  this: KMSProvider,
  physicalId: string
): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
  let marker: string | undefined;
  do {
    const list = await this.getClient().send(
      new ListAliasesCommand({ ...(marker && { Marker: marker }) })
    );
    const found = list.Aliases?.find(
      (a: { AliasName?: string | undefined }) => a.AliasName === physicalId
    );
    if (found) {
      const result: Record<string, unknown> = {};
      if (found.AliasName) result['AliasName'] = found.AliasName;
      if (found.TargetKeyId) result['TargetKeyId'] = found.TargetKeyId;
      return result;
    }
    marker = list.NextMarker;
  } while (marker);
  return RESOURCE_NOT_FOUND;
}

export async function importImpl(
  this: KMSProvider,
  input: ResourceImportInput
): Promise<ResourceImportResult | null> {
  if (input.resourceType === 'AWS::KMS::Alias') {
    const aliasName =
      input.knownPhysicalId ??
      (typeof input.properties?.['AliasName'] === 'string'
        ? input.properties['AliasName']
        : undefined);
    if (!aliasName) return null;
    try {
      let marker: string | undefined;
      do {
        const list = await this.getClient().send(
          new ListAliasesCommand({ ...(marker && { Marker: marker }) })
        );
        const found = list.Aliases?.find(
          (a: { AliasName?: string | undefined }) => a.AliasName === aliasName
        );
        if (found) return { physicalId: aliasName, attributes: {} };
        marker = list.NextMarker;
      } while (marker);
      return null;
    } catch (err) {
      if (err instanceof NotFoundException) return null;
      throw err;
    }
  }

  if (input.knownPhysicalId) {
    try {
      const { KeyMetadata } = await this.getClient().send(
        new DescribeKeyCommand({ KeyId: input.knownPhysicalId })
      );
      if (isPendingDeletionKeyState(KeyMetadata?.KeyState)) {
        warnPendingDeletion(
          this,
          input.logicalId,
          input.knownPhysicalId,
          KeyMetadata?.DeletionDate
        );
        return null;
      }
      return { physicalId: input.knownPhysicalId, attributes: {} };
    } catch (err) {
      if (err instanceof NotFoundException) return null;
      throw err;
    }
  }

  // No aws:cdk:path tag walk: AWS rejects aws:-prefixed tag writes, so the tag never exists.
  return null;
}
