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
 * Lambda MERGES these structs, so an omitted member keeps its live value; send CloudFormation's
 * reset value. Keys are dot-separated struct paths.
 */
export const UPDATE_CONFIGURATION_MEMBER_RESETS: Readonly<
  Record<string, Readonly<Record<string, unknown>>>
> = {
  // An empty string is the API's reset payload for KMSKeyArn.
  DurableConfig: { RetentionPeriodInDays: 14, KMSKeyArn: '' },
  'CapacityProviderConfig.LambdaManagedInstancesCapacityProviderConfig': {
    ExecutionEnvironmentMemoryGiBPerVCpu: 2,
  },
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * On readback-based updates, fill a reset only where the readback holds the member, else a
 * declared value could be stripped.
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
