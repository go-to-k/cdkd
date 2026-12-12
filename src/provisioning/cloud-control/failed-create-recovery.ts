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
 * negative; {@link CLOCK_SKEW_MS} only absorbs the two AWS clocks. An older
 * activation is someone else's: it is named, never adopted and never touched.
 * One still not found when the bounded poll ends is named for a manual check.
 * Nothing here re-activates.
 */
import { ambientClientDefaults } from '../../utils/ambient-client-defaults.js';
import { isAmbiguousCcHandlerErrorCode } from '../../deployment/retryable-errors.js';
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
 * create that named none. `failed-create-unlocatable-population-8179.test.ts`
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
  const check =
    `aws cloudformation describe-type --type ${name.kind} --type-name ${name.typeName}${regionFlag}` +
    ` (deactivate-type with the same arguments removes it)`;
  if (input.acceptedAt === undefined) {
    input.warn(
      `${subject}: the failed create may have activated ${name.kind} ${name.typeName} in AWS, and ` +
        `Cloud Control reported no acceptance time to tell whether this request did; check: ${check}.`
    );
    return undefined;
  }

  const reader = input.reader ?? describeRegistryType;
  const explicit = resolvedResourceTimeoutMs(input.resourceType);
  const boundMs = Math.min(
    explicit === undefined
      ? RECOVERY_BOUND_MS
      : Math.min(RECOVERY_BOUND_MS, Math.floor(explicit / 2)),
    enclosingDeadlineRemainingMs()
  );
  const notBefore = input.acceptedAt.getTime() - CLOCK_SKEW_MS;
  // The bound counts the pauses between reads (each read is one call, under
  // the SDK's own bounded retries), so it holds whatever the clock does.
  let waited = 0;
  let reads = 0;
  let interrupted = false;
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
      input.warn(
        `${subject}: the failed create may have activated ${name.kind} ${name.typeName} in AWS, and ` +
          `cdkd could not read it (${text}); check: ${check}.`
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
      // A handler that failed before acting (a code the engine retries) can
      // meet an older activation too, so this says only what THIS attempt did.
      const when =
        read.timeCreated === undefined
          ? 'its activation time is not reported, so cdkd cannot attribute it to this attempt'
          : `activated ${read.timeCreated.toISOString()}, before this attempt was accepted`;
      input.warn(
        `${subject}: ${name.kind} ${name.typeName} is activated in AWS, but this attempt did not ` +
          `activate it (${when}); cdkd does not touch it or record it from this attempt.`
      );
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
    : `${reads} read(s) over ${Math.round(waited / 1000)}s did not find it`;
  input.warn(
    `${subject}: the failed create may have activated ${name.kind} ${name.typeName} in AWS, and ` +
      `${why}; check: ${check}.`
  );
  return undefined;
}
