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

/**
 * The alias of the HMAC key NoEcho value MACs are made with, one per account
 * and region. Created by the first deploy that needs one (go-to-k/cdkd#7270);
 * `cdkd bootstrap` created it in every region it bootstrapped before that.
 */
export const NOECHO_MAC_KEY_ALIAS = 'alias/cdkd-noecho-mac';

/** What {@link ensureNoEchoMacKey} reports. */
export type NoEchoMacKeyStatus = 'created' | 'exists' | 'skipped' | 'failed';

/** An AWS error's `name`, never its message (which can quote account and role). */
function errorName(error: unknown): string {
  const raw = (error as { name?: unknown } | null)?.name;
  return typeof raw === 'string' && /^[A-Za-z][A-Za-z0-9]{0,63}$/.test(raw) ? raw : 'Error';
}

/**
 * The actions the key policy lets IAM policies of the account grant on the
 * key: administration (no `kms:CreateGrant`, which could hand out any
 * operation) plus `kms:GenerateMac`. Not `kms:VerifyMac` nor anything else a
 * deploy does not call.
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

/**
 * The key policy of the MAC key: the account root (so IAM policies decide who
 * may act) for {@link NOECHO_MAC_KEY_ADMIN_ACTIONS} and `kms:GenerateMac`
 * only. `kms:PutKeyPolicy` stays in, so the policy passes KMS's lockout check.
 */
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

/** The partition of an ARN (`aws` when unreadable). */
export function partitionOfArn(arn: string | undefined): string {
  const partition = arn?.split(':')[1];
  return partition !== undefined && /^aws(-[a-z]+)*$/.test(partition) ? partition : 'aws';
}

/** Whether a `DescribeKey` answer names a key MACs can be made with. */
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

/** How long a replacement waits before reading the alias it pointed (a racing process's UpdateAlias). */
export const REPLACEMENT_SETTLE_MS = 3_000;

/** The permissions creating the key takes, named by every failure. */
const CREATE_PERMISSIONS =
  'kms:DescribeKey, kms:CreateKey, kms:PutKeyPolicy and kms:CreateAlias (kms:UpdateAlias to replace a key pending deletion)';

/**
 * go-to-k/cdkd#6146: the HMAC KMS key whose `GenerateMac` lets a deploy tell
 * whether a `NoEcho` parameter value changed since the last deploy, under
 * {@link NOECHO_MAC_KEY_ALIAS} in `region`.
 *
 * Idempotent: an alias already naming an enabled HMAC key is kept, its policy
 * untouched. A new key takes {@link noEchoMacKeyPolicy} (least privilege: the
 * account's IAM policies may grant `kms:GenerateMac` and administration, never
 * `kms:VerifyMac`). Never throws: without the key a deploy behaves as before
 * (a write-only property a `NoEcho` parameter feeds is re-sent), so a failure
 * is reported with the error name only. Not made against an AWS Emulator
 * target. `keyArn` is the usable key's ARN when the answer is `created` or
 * `exists` and KMS named it.
 */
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
  // go-to-k/cdkd#7270: an alias naming a key pending deletion (a user retired
  // it, alias left in place) is pointed at a new key, so the deploy that
  // needs one is not left without MACs for the deletion window.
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
    // A concurrent deploy (another process) may point it at its own key after
    // ours; UpdateAlias reports no conflict, so read the alias again after a
    // pause long enough for a racing replacement to land. Whichever key it
    // names is the one deploys use, and ours is retired if it lost.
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
    // A concurrent deploy won the alias: keep its key, retire ours.
    const name = errorName(error);
    await retireOurs();
    if (name !== 'AlreadyExistsException') return failed('kms:CreateAlias', error);
    // The winner's alias must name a key deploys can use.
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

/** One creation per caller identity and region per process (`deploy --all` runs stacks concurrently). */
const inFlight = new Map<string, Promise<{ status: NoEchoMacKeyStatus; keyArn?: string }>>();

/**
 * go-to-k/cdkd#7270: the deploy's lazy {@link ensureNoEchoMacKey}, called
 * when the first `kms:GenerateMac` of a run finds no key. The caller's
 * account comes from `sts:GetCallerIdentity`; a failure there is `failed`.
 * Never throws.
 */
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
  // Per caller: another identity of the same account may hold the
  // permissions this one was refused.
  const slot = JSON.stringify([caller ?? `${partition}:${account}`, region]);
  let pending = inFlight.get(slot);
  if (pending === undefined) {
    const kms = new KMSClient({ ...ambientClientDefaults(), region });
    pending = ensureNoEchoMacKey({ kms, region, accountId: account, partition, report }).finally(
      () => kms.destroy()
    );
    // Kept for the process, a failure too: the other stacks of the run would
    // only repeat the refusal and its line.
    inFlight.set(slot, pending);
  }
  return pending;
}

/** Keys this process made a MAC with: in use, whatever a cached check said. */
const usedThisProcess = new Set<string>();

/** go-to-k/cdkd#7270: records that a MAC was made with `keyArn` in this process. */
export function noteNoEchoMacKeyUsed(keyArn: string): void {
  usedThisProcess.add(keyArn);
}

/** Whether this process made a MAC with `keyArn` (the deploy-end notice's guard). */
export function wasNoEchoMacKeyUsed(keyArn: string): boolean {
  return usedThisProcess.has(keyArn);
}

/** Test seam: forget the process's creations and uses. */
export function resetNoEchoMacKeyCreations(): void {
  inFlight.clear();
  usedThisProcess.clear();
}
