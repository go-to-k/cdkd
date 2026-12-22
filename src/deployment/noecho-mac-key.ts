import {
  CreateAliasCommand,
  CreateKeyCommand,
  DescribeKeyCommand,
  KMSClient,
  ScheduleKeyDeletionCommand,
  UpdateAliasCommand,
} from '@aws-sdk/client-kms';
import { GetCallerIdentityCommand, STSClient } from '@aws-sdk/client-sts';
import { ambientClientDefaults } from '../utils/ambient-client-defaults.js';
import { awsEndpointOverrideActive } from '../utils/aws-client-defaults.js';

export const NOECHO_MAC_KEY_ALIAS = 'alias/cdkd-noecho-mac';

export type NoEchoMacKeyStatus = 'created' | 'exists' | 'skipped' | 'failed';

/** Use the error name only: AWS messages can quote account and role. */
function errorName(error: unknown): string {
  const raw = (error as { name?: unknown } | null)?.name;
  return typeof raw === 'string' && /^[A-Za-z][A-Za-z0-9]{0,63}$/.test(raw) ? raw : 'Error';
}

/**
 * Administration actions only: no kms:CreateGrant, which could hand out any operation, and no
 * kms:VerifyMac, which a deploy never calls.
 */
export const NOECHO_MAC_KEY_ADMIN_ACTIONS = [
  'kms:DescribeKey',
  'kms:GetKeyPolicy',
  'kms:PutKeyPolicy',
  'kms:ListResourceTags',
  'kms:ListGrants',
  'kms:RevokeGrant',
  'kms:CreateAlias',
  'kms:UpdateAlias',
  'kms:DeleteAlias',
  'kms:EnableKey',
  'kms:DisableKey',
  'kms:UpdateKeyDescription',
  'kms:TagResource',
  'kms:UntagResource',
  'kms:ScheduleKeyDeletion',
  'kms:CancelKeyDeletion',
] as const;

/** kms:PutKeyPolicy must stay in the policy to pass KMS's lockout check. */
export function noEchoMacKeyPolicy(partition: string, accountId: string): string {
  const root = { AWS: `arn:${partition}:iam::${accountId}:root` };
  return JSON.stringify({
    Version: '2012-10-17',
    Statement: [
      {
        Sid: 'KeyAdministration',
        Effect: 'Allow',
        Principal: root,
        Action: [...NOECHO_MAC_KEY_ADMIN_ACTIONS],
        Resource: '*',
      },
      {
        Sid: 'GenerateMacThroughIam',
        Effect: 'Allow',
        Principal: root,
        Action: 'kms:GenerateMac',
        Resource: '*',
      },
    ],
  });
}

export function partitionOfArn(arn: string | undefined): string {
  const partition = arn?.split(':')[1];
  return partition !== undefined && /^aws(-[a-z]+)*$/.test(partition) ? partition : 'aws';
}

export function isUsableNoEchoMacKey(
  meta:
    | { KeySpec?: string | undefined; KeyUsage?: string | undefined; KeyState?: string | undefined }
    | undefined
): boolean {
  return (
    meta?.KeySpec === 'HMAC_256' &&
    meta.KeyUsage === 'GENERATE_VERIFY_MAC' &&
    meta.KeyState === 'Enabled'
  );
}

export const REPLACEMENT_SETTLE_MS = 3_000;

const CREATE_PERMISSIONS =
  'kms:DescribeKey, kms:CreateKey, kms:PutKeyPolicy and kms:CreateAlias (kms:UpdateAlias to replace a key pending deletion)';

export async function ensureNoEchoMacKey(args: {
  kms: Pick<KMSClient, 'send'>;
  region: string;
  accountId: string;
  partition: string;
  report: (message: string) => void;
}): Promise<{ status: NoEchoMacKeyStatus; keyArn?: string }> {
  const { kms, region, accountId, partition, report } = args;
  if (awsEndpointOverrideActive()) return { status: 'skipped' };
  const failed = (step: string, error: unknown): { status: NoEchoMacKeyStatus } => {
    report(
      `Could not create the NoEcho value MAC key ${NOECHO_MAC_KEY_ALIAS} in ${region} ` +
        `(${errorName(error)} from ${step}): a write-only property a NoEcho parameter feeds ` +
        `is re-sent on this deploy. Grant the deploying identity ${CREATE_PERMISSIONS} once ` +
        'to let a deploy create it.'
    );
    return { status: 'failed' };
  };
  const unusable = (): { status: NoEchoMacKeyStatus } => {
    report(
      `${NOECHO_MAC_KEY_ALIAS} in ${region} does not name an enabled HMAC_256 key, so deploys ` +
        'make no NoEcho value MACs. Point the alias at an enabled HMAC_256 key, or delete the ' +
        'alias and the next deploy that needs one creates it.'
    );
    return { status: 'failed' };
  };
  const existing = (
    meta: { Arn?: string | undefined } | undefined
  ): { status: NoEchoMacKeyStatus; keyArn?: string } => ({
    status: 'exists',
    ...(typeof meta?.Arn === 'string' && { keyArn: meta.Arn }),
  });
  let replacing = false;
  try {
    const meta = (await kms.send(new DescribeKeyCommand({ KeyId: NOECHO_MAC_KEY_ALIAS })))
      .KeyMetadata;
    if (isUsableNoEchoMacKey(meta)) return existing(meta);
    if (meta?.KeyState !== 'PendingDeletion') return unusable();
    replacing = true;
  } catch (error) {
    if (errorName(error) !== 'NotFoundException') return failed('kms:DescribeKey', error);
  }
  let keyId: string | undefined;
  let keyArn: string | undefined;
  try {
    const created = await kms.send(
      new CreateKeyCommand({
        KeySpec: 'HMAC_256',
        KeyUsage: 'GENERATE_VERIFY_MAC',
        Policy: noEchoMacKeyPolicy(partition, accountId),
        Description:
          'cdkd: MACs of NoEcho parameter values, so a deploy re-sends a write-only property only when its value changed',
        Tags: [{ TagKey: 'cdkd:purpose', TagValue: 'noecho-value-mac' }],
      })
    );
    keyId = created.KeyMetadata?.KeyId;
    keyArn = created.KeyMetadata?.Arn;
    if (keyId === undefined) return failed('kms:CreateKey', new Error('no key id'));
  } catch (error) {
    return failed('kms:CreateKey', error);
  }
  const retireOurs = (): Promise<void> =>
    kms.send(new ScheduleKeyDeletionCommand({ KeyId: keyId, PendingWindowInDays: 7 })).then(
      () => undefined,
      (retireError: unknown) =>
        report(
          `Could not schedule the deletion of the unused KMS key ${keyId} in ${region} ` +
            `(${errorName(retireError)}); schedule it by hand: aws kms schedule-key-deletion ` +
            `--key-id ${keyId} --pending-window-in-days 7 --region ${region}`
        )
    );
  if (replacing) {
    try {
      await kms.send(
        new UpdateAliasCommand({ AliasName: NOECHO_MAC_KEY_ALIAS, TargetKeyId: keyId })
      );
    } catch (error) {
      await retireOurs();
      return failed('kms:UpdateAlias', error);
    }
    // UpdateAlias reports no conflict: pause, then re-read the alias, and retire our key if a
    // concurrent deploy won.
    await new Promise((resolve) => setTimeout(resolve, REPLACEMENT_SETTLE_MS));
    try {
      const now = (await kms.send(new DescribeKeyCommand({ KeyId: NOECHO_MAC_KEY_ALIAS })))
        .KeyMetadata;
      if (now?.KeyId !== keyId) {
        await retireOurs();
        return isUsableNoEchoMacKey(now) ? existing(now) : unusable();
      }
    } catch (describeError) {
      return failed('kms:DescribeKey', describeError);
    }
    report(
      `Created the NoEcho value MAC key ${NOECHO_MAC_KEY_ALIAS} in ${region} (the key it named is pending deletion)`
    );
    return { status: 'created', ...(typeof keyArn === 'string' && { keyArn }) };
  }
  try {
    await kms.send(new CreateAliasCommand({ AliasName: NOECHO_MAC_KEY_ALIAS, TargetKeyId: keyId }));
  } catch (error) {
    const name = errorName(error);
    await retireOurs();
    if (name !== 'AlreadyExistsException') return failed('kms:CreateAlias', error);
    try {
      const won = (await kms.send(new DescribeKeyCommand({ KeyId: NOECHO_MAC_KEY_ALIAS })))
        .KeyMetadata;
      return isUsableNoEchoMacKey(won) ? existing(won) : unusable();
    } catch (describeError) {
      return failed('kms:DescribeKey', describeError);
    }
  }
  report(`Created the NoEcho value MAC key ${NOECHO_MAC_KEY_ALIAS} in ${region}`);
  return { status: 'created', ...(typeof keyArn === 'string' && { keyArn }) };
}

const inFlight = new Map<string, Promise<{ status: NoEchoMacKeyStatus; keyArn?: string }>>();

export async function ensureNoEchoMacKeyForDeploy(args: {
  region: string;
  report: (message: string) => void;
}): Promise<{ status: NoEchoMacKeyStatus; keyArn?: string }> {
  const { region, report } = args;
  const sts = new STSClient({ ...ambientClientDefaults(), region });
  let account: string | undefined;
  let caller: string | undefined;
  let partition: string;
  try {
    const identity = await sts.send(new GetCallerIdentityCommand({}));
    account = identity.Account;
    caller = identity.Arn;
    partition = partitionOfArn(identity.Arn);
  } catch (error) {
    report(
      `Could not create the NoEcho value MAC key ${NOECHO_MAC_KEY_ALIAS} in ${region} ` +
        `(${errorName(error)} from sts:GetCallerIdentity): a write-only property a NoEcho ` +
        'parameter feeds is re-sent on this deploy.'
    );
    return { status: 'failed' };
  } finally {
    sts.destroy();
  }
  if (account === undefined || !/^\d{12}$/.test(account)) return { status: 'failed' };
  const slot = JSON.stringify([caller ?? `${partition}:${account}`, region]);
  let pending = inFlight.get(slot);
  if (pending === undefined) {
    const kms = new KMSClient({ ...ambientClientDefaults(), region });
    pending = ensureNoEchoMacKey({ kms, region, accountId: account, partition, report }).finally(
      () => kms.destroy()
    );
    inFlight.set(slot, pending);
  }
  return pending;
}

const usedThisProcess = new Set<string>();

export function noteNoEchoMacKeyUsed(keyArn: string): void {
  usedThisProcess.add(keyArn);
}

export function wasNoEchoMacKeyUsed(keyArn: string): boolean {
  return usedThisProcess.has(keyArn);
}

export function resetNoEchoMacKeyCreations(): void {
  inFlight.clear();
  usedThisProcess.clear();
}
