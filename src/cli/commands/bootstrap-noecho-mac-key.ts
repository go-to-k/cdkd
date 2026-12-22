import { DescribeKeyCommand, type KMSClient } from '@aws-sdk/client-kms';
import { awsEndpointOverrideActive } from '../../utils/aws-client-defaults.js';
import { isUsableNoEchoMacKey, NOECHO_MAC_KEY_ALIAS } from '../../deployment/noecho-mac-key.js';
import {
  countNoEchoMacKeyUsers,
  noEchoMacKeyDeleteCommand,
  type NoEchoMacKeyUserSource,
} from '../../deployment/noecho-mac-key-retire.js';

/** Never delete the key: stacks of another state bucket or prefix may use it. Never throws. */
export async function reportNoEchoMacKey(args: {
  kms: Pick<KMSClient, 'send'>;
  region: string;
  bucketName: string;
  prefix: string;
  stacks?: NoEchoMacKeyUserSource;
  report: (message: string) => void;
  debug: (message: string) => void;
}): Promise<void> {
  const { kms, region, bucketName, prefix, stacks, report, debug } = args;
  if (awsEndpointOverrideActive()) return;
  let keyArn: string;
  try {
    const meta = (await kms.send(new DescribeKeyCommand({ KeyId: NOECHO_MAC_KEY_ALIAS })))
      .KeyMetadata;
    if (!isUsableNoEchoMacKey(meta) || typeof meta?.Arn !== 'string') return;
    keyArn = meta.Arn;
  } catch (error) {
    debug(`NoEcho value MAC key not read (${errorName(error)} from kms:DescribeKey)`);
    return;
  }
  let using = 0;
  let unreadable = 0;
  if (stacks !== undefined) {
    try {
      const counted = await countNoEchoMacKeyUsers(stacks, region, new Set([keyArn]));
      using = counted.users.get(keyArn) ?? 0;
      unreadable = counted.unreadable;
    } catch (error) {
      debug(`NoEcho value MAC key: state not listed (${errorName(error)})`);
      return;
    }
  }
  if (using > 0) {
    report(
      `NoEcho value MAC key: ${NOECHO_MAC_KEY_ALIAS} (${using} stack${using === 1 ? '' : 's'} ` +
        `of ${bucketName} (prefix ${prefix}) in ${region} compare${using === 1 ? 's' : ''} NoEcho parameter values with it)`
    );
    return;
  }
  if (unreadable > 0) {
    report(
      `NoEcho value MAC key: ${NOECHO_MAC_KEY_ALIAS} (${unreadable} state file${unreadable === 1 ? '' : 's'} ` +
        `of ${bucketName} (prefix ${prefix}) in ${region} could not be read to tell whether it is used)`
    );
    return;
  }
  const command = noEchoMacKeyDeleteCommand(keyArn);
  report(
    `NoEcho value MAC key ${NOECHO_MAC_KEY_ALIAS} exists in ${region}, and no stack of ` +
      `${bucketName} (prefix ${prefix}) there holds a value MAC made with it. cdkd bootstrap no ` +
      'longer creates this key: a deploy creates it when it creates or updates a resource that ' +
      'reads a NoEcho parameter. ' +
      'If no stack of another state bucket or prefix uses it either, delete it to stop its ' +
      `monthly charge${command === undefined ? '.' : `: ${command}`} ` +
      'A stack that did use it re-sends that property once, and its next deploy creates a new key.'
  );
}

/** Return only the AWS error name: the message can quote account and role. */
function errorName(error: unknown): string {
  const raw = (error as { name?: unknown } | null)?.name;
  return typeof raw === 'string' && /^[A-Za-z][A-Za-z0-9]{0,63}$/.test(raw) ? raw : 'Error';
}
