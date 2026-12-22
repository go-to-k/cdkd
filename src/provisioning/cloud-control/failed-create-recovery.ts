/**
 * TypeActivation can report FAILED with no id after activating. ActivateType upserts, so adopt
 * only a TimeCreated at or after request acceptance.
 */
import { ambientClientDefaults } from '../../utils/ambient-client-defaults.js';
import {
  isAmbiguousCcHandlerErrorCode,
  isRetryableTransientError,
  retryClassificationText,
} from '../../deployment/retryable-errors.js';
import { resolvedResourceTimeoutMs } from '../resource-timeout-registry.js';
import {
  enclosingDeadlineExpired,
  enclosingDeadlineRemainingMs,
} from '../../deployment/resource-deadline.js';
import { CloudControlOperationFailedError } from './shared.js';
import { waitUnlessInterrupted } from './handler-settle.js';

export interface RegistryTypeRead {
  arn: string;
  timeCreated: Date | undefined;
}

export type RegistryTypeReader = (
  kind: string,
  typeName: string,
  region: string | undefined
) => Promise<RegistryTypeRead | undefined>;

export const describeRegistryType: RegistryTypeReader = async (kind, typeName, region) => {
  const { CloudFormationClient, DescribeTypeCommand } =
    await import('@aws-sdk/client-cloudformation');
  const client = new CloudFormationClient({
    ...ambientClientDefaults(),
    ...(region !== undefined && { region }),
  });
  try {
    const out = await client.send(
      new DescribeTypeCommand({ Type: kind as 'HOOK' | 'MODULE' | 'RESOURCE', TypeName: typeName })
    );
    if (out.Arn === undefined) return undefined;
    return { arn: out.Arn, timeCreated: out.TimeCreated };
  } catch (error) {
    if ((error as { name?: string } | undefined)?.name === 'TypeNotFoundException') {
      return undefined;
    }
    throw error;
  } finally {
    client.destroy();
  }
};

export function activatedTypeName(
  properties: Record<string, unknown>
): { kind: string; typeName: string } | undefined {
  const publicArn =
    typeof properties['PublicTypeArn'] === 'string' ? properties['PublicTypeArn'] : '';
  const arnMatch = /:type\/(hook|module|resource)\/[^/]+\/([A-Za-z0-9-]+)$/i.exec(publicArn);
  const declaredKind = typeof properties['Type'] === 'string' ? properties['Type'] : undefined;
  const kind = (declaredKind ?? arnMatch?.[1])?.toUpperCase();
  if (kind === undefined) return undefined;
  // With no alias, the private name is the public ARN's last segment with `-` as `::`.
  const alias = properties['TypeNameAlias'];
  const declaredName = properties['TypeName'];
  const typeName =
    typeof alias === 'string' && alias !== ''
      ? alias
      : typeof declaredName === 'string' && declaredName !== ''
        ? declaredName
        : arnMatch !== null
          ? arnMatch[2]!.replace(/-/g, '::')
          : undefined;
  return typeName === undefined ? undefined : { kind, typeName };
}

export const CLOCK_SKEW_MS = 1_000;
export const RECOVERY_POLL_MS = 2_000;
export const RECOVERY_BOUND_MS = 30_000;

export const FAILED_CREATE_RECOVERY_TYPES: ReadonlySet<string> = new Set([
  'AWS::CloudFormation::TypeActivation',
]);

export interface FailedCreateRecoveryInput {
  logicalId: string;
  resourceType: string;
  properties: Record<string, unknown>;
  error: unknown;
  acceptedAt: Date | undefined;
  region: () => Promise<string | undefined>;
  warn: (message: string) => void;
  info: (message: string) => void;
  sleep: (ms: number) => Promise<void>;
  reader?: RegistryTypeReader;
}

export async function recoverFailedCreateIdentifier(
  input: FailedCreateRecoveryInput
): Promise<string | undefined> {
  const { error } = input;
  if (!FAILED_CREATE_RECOVERY_TYPES.has(input.resourceType)) return undefined;
  if (!(error instanceof CloudControlOperationFailedError)) return undefined;
  if (error.ccOperation !== 'CREATE' || error.physicalId) return undefined;
  if (!isAmbiguousCcHandlerErrorCode(error.ccErrorCode)) return undefined;

  const subject = `${input.logicalId} (${input.resourceType})`;
  const region = await input.region();
  const regionFlag = region === undefined ? '' : ` --region ${region}`;
  const name = activatedTypeName(input.properties);
  if (name === undefined) {
    input.warn(
      `${subject}: the failed create may have activated an extension in AWS, and cdkd could not ` +
        `derive its name from the template to check; list the account's activated extensions ` +
        `(aws cloudformation list-types --visibility PRIVATE${regionFlag}) and deactivate it if it is there.`
    );
    return undefined;
  }
  const check = `aws cloudformation describe-type --type ${name.kind} --type-name ${name.typeName}${regionFlag}`;
  if (input.acceptedAt === undefined) {
    input.warn(
      `${subject}: the failed create may have activated ${name.kind} ${name.typeName} in AWS, and ` +
        `Cloud Control reported no acceptance time to tell whether this request did; check: ${check}.`
    );
    return undefined;
  }
  const accepted = input.acceptedAt;
  const notBefore = accepted.getTime() - CLOCK_SKEW_MS;
  const replayed = isRetryableTransientError(error, retryClassificationText(error));

  const reader = input.reader ?? describeRegistryType;
  const explicit = resolvedResourceTimeoutMs(input.resourceType);
  const boundMs = replayed
    ? 0
    : Math.min(
        explicit === undefined
          ? RECOVERY_BOUND_MS
          : Math.min(RECOVERY_BOUND_MS, Math.floor(explicit / 2)),
        enclosingDeadlineRemainingMs()
      );
  // The bound counts only pauses between reads, so it holds whatever the clock does.
  let waited = 0;
  let reads = 0;
  let interrupted = false;
  let lastOlder: RegistryTypeRead | undefined;
  const replayedWarning = (what: string): void =>
    input.warn(
      `${subject}: ${name.kind} ${name.typeName} ${what}; a retry of the create that succeeds ` +
        `records it. If the create's retries do not succeed, check: ${check} (a TimeCreated at ` +
        `or after ${accepted.toISOString()} means this attempt activated it).`
    );
  input.info(
    `${subject}: Cloud Control reported ${error.ccErrorCode} with no identifier; checking whether ` +
      `${name.kind} ${name.typeName} was activated by this request`
  );
  for (;;) {
    let read: RegistryTypeRead | undefined;
    try {
      reads++;
      read = await reader(name.kind, name.typeName, region);
    } catch (readError) {
      const text = (readError as { name?: string } | undefined)?.name ?? 'Error';
      if (replayed) {
        replayedWarning(`could not be read (${text})`);
        return undefined;
      }
      input.warn(
        `${subject}: the failed create may have activated ${name.kind} ${name.typeName} in AWS, and ` +
          `cdkd could not read it (${text}); ${checkAdvice(check, accepted)}`
      );
      return undefined;
    }
    if (read !== undefined) {
      const created = read.timeCreated?.getTime();
      if (created !== undefined && created >= notBefore) {
        input.warn(
          `${subject}: Cloud Control reported ${error.ccErrorCode} with no identifier, but this ` +
            `request activated ${name.kind} ${name.typeName}; recorded as created.`
        );
        return read.arn;
      }
    }
    lastOlder = read;
    if (replayed) {
      replayedWarning('was not shown as activated by this attempt');
      return undefined;
    }
    if (waited >= boundMs || enclosingDeadlineExpired()) break;
    const pause = Math.max(1, Math.min(RECOVERY_POLL_MS, boundMs - waited));
    const completed = await waitUnlessInterrupted(
      input.sleep,
      pause,
      `waiting for ${name.typeName}`
    );
    waited += pause;
    if (!completed) {
      interrupted = true;
      break;
    }
  }
  const why = interrupted
    ? 'the wait for it was interrupted'
    : `${reads} read(s) over ${Math.round(waited / 1000)}s did not attribute it to this request`;
  const last =
    lastOlder === undefined
      ? 'not found'
      : `activated, TimeCreated ${lastOlder.timeCreated?.toISOString() ?? 'not reported'}`;
  input.warn(
    `${subject}: ${name.kind} ${name.typeName} may have been activated by the failed create, and ` +
      `it is not attributable to this attempt (${why}; last read: ${last}). cdkd leaves it ` +
      `as it is; ${checkAdvice(check, accepted)}`
  );
  return undefined;
}

function checkAdvice(check: string, accepted: Date): string {
  return (
    `check: ${check}. A TimeCreated at or after ${accepted.toISOString()} means this attempt ` +
    `activated it (deactivate-type with the same arguments removes it); an earlier one predates ` +
    `this attempt and may be an earlier attempt's of this deploy, or another writer's.`
  );
}
