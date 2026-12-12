/**
 * go-to-k/cdkd#8179: a Cloud Control CREATE whose handler reported FAILED
 * without an identifier after the service call had already succeeded.
 *
 * Measured on `AWS::CloudFormation::TypeActivation` (us-east-1, 2026-12-12,
 * CloudTrail beside each Cloud Control request status): the handler calls
 * `ActivateType`, which succeeds and returns the type ARN, then in the same
 * second `DescribeType` on the new type, which intermittently answers
 * `TypeNotFoundException` (the registry's read-after-write lag). The handler
 * then reports `InternalFailure` "Resource Handler Internal Failure" with NO
 * identifier: 6 of about 50 creates that day, on fresh and reused aliases and
 * with execution roles old and new; 0 of 26 the hour after, through Cloud
 * Control, cdkd and CloudFormation alike (CloudFormation runs the same
 * handler). The activation stays in the account while the failed create
 * records no physical id, so cdkd neither tracked nor named it.
 *
 * The activation is found again by the name the template gives it, and
 * adopted only when THIS request made it: `ActivateType` is an upsert (a
 * Cloud Control create over an alias already active succeeds and resets the
 * type's `TimeCreated`, measured), so a `TimeCreated` at or after the moment
 * Cloud Control accepted the request is this request's activation. Measured
 * gap from that moment to `TimeCreated`: +2.0 s to +2.6 s (6 requests), never
 * negative; {@link CLOCK_SKEW_MS} only absorbs the two AWS clocks. A read
 * showing an OLDER activation is not final: this request's upsert may not be
 * visible yet, so it is polled like a miss. What is still unattributed when
 * the bounded poll ends is named with the rule to check it by, never adopted
 * and never touched. Nothing here re-activates.
 *
 * A code the engine replays (`isRetryableTransientError`: a handler
 * `Throttling`, or an ambiguous code whose text matches a retry pattern) gets
 * one read and no removal advice: a successful replay's upsert records the
 * type. Its warning still names the type and the rule, since the engine may
 * not replay (its last attempt, an interrupt).
 *
 * Limit: the provenance rule cannot tell this request's activation from
 * another writer's upsert of the same name after the request was accepted.
 * The successful create has the same exposure (its upsert takes the name over).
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

/** What a registry read of an extension returns that the verdict needs. */
export interface RegistryTypeRead {
  arn: string;
  timeCreated: Date | undefined;
}

/** Reads an extension by kind and name; `undefined` when it is not found. */
export type RegistryTypeReader = (
  kind: string,
  typeName: string,
  region: string | undefined
) => Promise<RegistryTypeRead | undefined>;

/** `cloudformation:DescribeType`, in the create's region, loaded on demand. */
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

/** The private name and kind an activation is registered under, from its desired properties. */
export function activatedTypeName(
  properties: Record<string, unknown>
): { kind: string; typeName: string } | undefined {
  const publicArn =
    typeof properties['PublicTypeArn'] === 'string' ? properties['PublicTypeArn'] : '';
  // `arn:<partition>:cloudformation:<region>::type/<kind>/<publisher>/<A-B-C>`
  const arnMatch = /:type\/(hook|module|resource)\/[^/]+\/([A-Za-z0-9-]+)$/i.exec(publicArn);
  const declaredKind = typeof properties['Type'] === 'string' ? properties['Type'] : undefined;
  const kind = (declaredKind ?? arnMatch?.[1])?.toUpperCase();
  if (kind === undefined) return undefined;
  // Measured: with no alias, the private name is the public one (the ARN's
  // last segment, `AWS-Hooks-GuardHook` -> `AWS::Hooks::GuardHook`).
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

/** How far `TimeCreated` may read before the request's acceptance and still be this request's. */
export const CLOCK_SKEW_MS = 1_000;
/** The pause between registry reads while the new type is not yet visible. */
export const RECOVERY_POLL_MS = 2_000;
/** The longest the registry is polled for the new type. */
export const RECOVERY_BOUND_MS = 30_000;

/**
 * Every Cloud Control type cdkd recovers an identifier for after a FAILED
 * create that named none. `cc-failed-create-unlocatable-population-8179.test.ts`
 * holds the rest of the population (types whose primary identifier is all
 * read-only) to its unreviewed baseline.
 */
export const FAILED_CREATE_RECOVERY_TYPES: ReadonlySet<string> = new Set([
  'AWS::CloudFormation::TypeActivation',
]);

export interface FailedCreateRecoveryInput {
  logicalId: string;
  resourceType: string;
  /** The desired properties the create sent. */
  properties: Record<string, unknown>;
  error: unknown;
  /** When Cloud Control accepted the request (its first progress event's `EventTime`). */
  acceptedAt: Date | undefined;
  region: () => Promise<string | undefined>;
  warn: (message: string) => void;
  info: (message: string) => void;
  sleep: (ms: number) => Promise<void>;
  /** Defaults to {@link describeRegistryType}. */
  reader?: RegistryTypeReader;
}

/**
 * After a Cloud Control CREATE failed: the identifier of the resource this
 * request made, to record as created, or `undefined` when there is none to
 * adopt (the caller then surfaces the original failure). Only a
 * {@link FAILED_CREATE_RECOVERY_TYPES} type whose FAILED event carried no
 * identifier and a code that leaves open that the handler acted is read.
 */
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
  // The manual check names the create's region: the CLI's default may differ.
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
  // The engine replays this failure: one read, adopted when it is already
  // ours, else the replay's upsert records the type. No advice either way.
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
  // The bound counts the pauses between reads (each read is one call, under
  // the SDK's own bounded retries), so it holds whatever the clock does.
  let waited = 0;
  let reads = 0;
  let interrupted = false;
  // The last read's activation when this request cannot be shown to own it
  // (undefined after a miss).
  let lastOlder: RegistryTypeRead | undefined;
  // A replayed code's line: the engine may NOT replay (its last attempt, an
  // interrupt), so it names the type and the rule at warn level, without
  // removal advice for a type a successful retry records.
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
    // An older read is possibly this request's upsert, not visible yet:
    // polled like a miss.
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

/** How to tell, by hand, whether this attempt activated the type. */
function checkAdvice(check: string, accepted: Date): string {
  return (
    `check: ${check}. A TimeCreated at or after ${accepted.toISOString()} means this attempt ` +
    `activated it (deactivate-type with the same arguments removes it); an earlier one predates ` +
    `this attempt and may be an earlier attempt's of this deploy, or another writer's.`
  );
}
