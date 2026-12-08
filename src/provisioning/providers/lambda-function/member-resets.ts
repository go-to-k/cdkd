/**
 * The template properties `update()` compares and sends through one
 * `UpdateFunctionConfiguration` call.
 */
export const UPDATE_CONFIGURATION_FIELDS: readonly string[] = [
  'Role',
  'Handler',
  'Runtime',
  'Timeout',
  'MemorySize',
  'Description',
  'Environment',
  'Layers',
  'TracingConfig',
  'EphemeralStorage',
  'VpcConfig',
  'DeadLetterConfig',
  'KmsKeyArn',
  'FileSystemConfigs',
  'ImageConfig',
  'SnapStart',
  'LoggingConfig',
  'DurableConfig',
  'CapacityProviderConfig',
  'RuntimeConfig',
  'AcceleratorConfig',
];

/**
 * Members `UpdateFunctionConfiguration` KEEPS when omitted from a struct the
 * template still declares, where CloudFormation resets them.
 *
 * Lambda MERGES some request structs into the live configuration: a member left
 * out of a sent `DurableConfig` keeps its live value, so dropping
 * `RetentionPeriodInDays: 7` from a kept block left 7 days on the function,
 * while CloudFormation leaves the 14-day default, and a dropped `KMSKeyArn`
 * stayed where CloudFormation clears it (go-to-k/cdkd#7881, measured us-west-2
 * 2026-12-08 on a CloudFormation and a cdkd stack each). Other structs are
 * REPLACED whole (`ImageConfig`, go-to-k/cdkd#1225), so their omitted members
 * already reset. Each entry here is a member of the first kind whose
 * CloudFormation end state was measured, with the value CloudFormation leaves:
 * `update()` sends it explicitly whenever the struct is sent without that
 * member. A member CloudFormation keeps too stays out (its omission already
 * matches). `lambda-function-member-resets-7881.test.ts` classifies every
 * optional member of every struct `update()` sends through
 * `UpdateFunctionConfiguration`, so a member the schema adds fails there until
 * it is measured and placed.
 *
 * Keys are struct paths under the top-level property, dot-separated.
 */
export const UPDATE_CONFIGURATION_MEMBER_RESETS: Readonly<
  Record<string, Readonly<Record<string, unknown>>>
> = {
  // go-to-k/cdkd#7881, both measured: CloudFormation resets a removed
  // retention to Lambda's default 14 days, and a removed key to none (the
  // function's durable state goes back to an AWS-owned key, read back with no
  // `KMSKeyArn`). An empty string is the API's reset payload for the key
  // (probed: the live member is gone afterwards).
  DurableConfig: { RetentionPeriodInDays: 14, KMSKeyArn: '' },
  // CloudFormation sends the default 2 for an absent member, resetting the
  // live value (go-to-k/cdkd#5637). An absent
  // `PerExecutionEnvironmentMaxConcurrency` is kept by both.
  'CapacityProviderConfig.LambdaManagedInstancesCapacityProviderConfig': {
    ExecutionEnvironmentMemoryGiBPerVCpu: 2,
  },
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * `value` (the desired `field`) with every omitted member listed in
 * {@link UPDATE_CONFIGURATION_MEMBER_RESETS} filled with its reset value. A
 * struct that is absent, or not an object, is returned as is: the block's own
 * removal is handled elsewhere (`removalDefaults`, or a replacement), and an
 * unresolved value is never reshaped. Never mutates `value`.
 *
 * `readbackPrevious` is set when the desired bag is built on an AWS READBACK
 * (`drift --revert`, `UpdateContext.desiredFromAwsReadback`), where the
 * previous side is that readback too. A member is then filled only where the
 * readback holds it: `readCurrentState` reads every member listed here
 * (`lambda-function-readback-parity-7885.test.ts`), so one the readback lacks
 * is not set live and its reset would change nothing, while a member it could
 * not read would be missing from BOTH sides whatever is live, and its reset
 * would strip a value the template declares (a customer `KMSKeyArn` on
 * `DurableConfig`, which the readback lacked until go-to-k/cdkd#7885). A
 * member the readback does hold and the desired side lacks is a genuine
 * removal, reset as on a deploy.
 */
export function withMemberResets(
  field: string,
  value: unknown,
  readbackPrevious?: { previous: unknown }
): unknown {
  let result = value;
  for (const [structPath, resets] of Object.entries(UPDATE_CONFIGURATION_MEMBER_RESETS)) {
    const [top, ...rest] = structPath.split('.');
    if (top !== field) continue;
    const previousStruct =
      readbackPrevious === undefined ? undefined : { at: readAt(readbackPrevious.previous, rest) };
    result = fillAt(result, rest, resets, previousStruct);
  }
  return result;
}

function readAt(value: unknown, path: readonly string[]): unknown {
  let current = value;
  for (const key of path) {
    if (!isRecord(current)) return undefined;
    current = current[key];
  }
  return current;
}

function fillAt(
  value: unknown,
  path: readonly string[],
  resets: Readonly<Record<string, unknown>>,
  readbackStruct: { at: unknown } | undefined
): unknown {
  if (!isRecord(value)) return value;
  if (path.length === 0) {
    const filled: Record<string, unknown> = { ...value };
    for (const [member, reset] of Object.entries(resets)) {
      if (filled[member] != null) continue;
      if (
        readbackStruct !== undefined &&
        (!isRecord(readbackStruct.at) || readbackStruct.at[member] == null)
      ) {
        continue;
      }
      filled[member] = reset;
    }
    return filled;
  }
  const [head, ...rest] = path as [string, ...string[]];
  if (!isRecord(value[head])) return value;
  return { ...value, [head]: fillAt(value[head], rest, resets, readbackStruct) };
}
