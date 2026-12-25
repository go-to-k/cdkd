import { canonicalizeRegion } from '../../../utils/aws-partition.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { cdkdRemedy } from '../../../utils/pasteable-command.js';
import type { S3StateBackend } from '../../../state/s3-state-backend.js';
import { topLevelStackName } from '../../../state/stack-registry.js';

/**
 * Whether a cross-stack read names the migrated CloudFormation stack or one of its nested stacks,
 * under the record name a migration keeping the CloudFormation name would give it.
 */
export function namesMigratedCfnStack(
  sourceStack: string,
  sourceRegion: string,
  cfnStackName: string,
  region: string
): boolean {
  return (
    (sourceStack === cfnStackName || sourceStack.startsWith(`${cfnStackName}~`)) &&
    canonicalizeRegion(sourceRegion) === canonicalizeRegion(region)
  );
}

function readsMigratedCfnStack(
  entries: readonly unknown[] | undefined,
  cfnStackName: string,
  region: string
): boolean {
  return (entries ?? []).some((entry) => {
    if (entry === null || typeof entry !== 'object') return false;
    const { sourceStack, sourceRegion } = entry as {
      sourceStack?: unknown;
      sourceRegion?: unknown;
    };
    return (
      typeof sourceStack === 'string' &&
      typeof sourceRegion === 'string' &&
      namesMigratedCfnStack(sourceStack, sourceRegion, cfnStackName, region)
    );
  });
}

/** A consumer as the user deploys it: the top-level stack, with its region when it differs. */
function consumerLine(stackName: string, consumerRegion: string, region: string): string {
  const name = topLevelStackName(stackName);
  const other = canonicalizeRegion(consumerRegion) !== canonicalizeRegion(region);
  return other
    ? safeMsg`  - ${name} (${consumerRegion}): ${cdkdRemedy('cdkd deploy', name)}`
    : safeMsg`  - ${name}: ${cdkdRemedy('cdkd deploy', name)}`;
}

/**
 * A migration that renames the stack leaves each consumer read recorded under the CloudFormation
 * name, which no record carries afterwards (#9199): a destroy of the new record is not refused for
 * an `Fn::ImportValue` until the consumer deploys again, and an output read names the old stack
 * until then. Warns, naming each such consumer. Never throws.
 */
export async function warnConsumersOfRenamedMigration(args: {
  stateBackend: Pick<S3StateBackend, 'listStacks' | 'getState'>;
  cfnStackName: string;
  stackName: string;
  region: string;
  baseRegion: string;
  logger: { warn(message: string): void };
}): Promise<void> {
  const { stateBackend, cfnStackName, stackName, region, baseRegion, logger } = args;
  if (cfnStackName === stackName) return;
  const importers = new Set<string>();
  const readers = new Set<string>();
  const unreadable: string[] = [];
  try {
    const refs = await stateBackend.listStacks();
    await Promise.all(
      refs.map(async (ref) => {
        const refRegion = ref.region ?? baseRegion;
        try {
          const got = await stateBackend.getState(ref.stackName, refRegion, { readOnly: true });
          if (!got) return;
          const line = consumerLine(ref.stackName, refRegion, region);
          if (readsMigratedCfnStack(got.state.imports, cfnStackName, region)) importers.add(line);
          else if (readsMigratedCfnStack(got.state.outputReads, cfnStackName, region)) {
            readers.add(line);
          }
        } catch {
          unreadable.push(`${ref.stackName} (${refRegion})`);
        }
      })
    );
  } catch (err) {
    logger.warn(
      safeMsg`Could not list the cdkd stacks to find consumers of CloudFormation stack ${cfnStackName} ` +
        safeMsg`(${err instanceof Error ? err.name : typeof err}). A consumer that read its exports before this ` +
        safeMsg`migration records them under ${cfnStackName}, not ${stackName}: ` +
        safeMsg`deploy each such consumer again before destroying ${stackName}.`
    );
    return;
  }
  for (const line of importers) readers.delete(line);
  if (importers.size > 0) {
    logger.warn(
      [
        safeMsg`The migration records this stack as ${stackName}, but these cdkd stacks import its ` +
          safeMsg`exports under the CloudFormation stack name ${cfnStackName}, which no record carries ` +
          safeMsg`afterwards. Until each deploys again, ${cdkdRemedy('cdkd destroy', stackName)} is not ` +
          `refused while it imports them. Deploy each after this import, so its record names the new stack:`,
        ...[...importers].sort(),
      ].join('\n')
    );
  }
  if (readers.size > 0) {
    logger.warn(
      [
        safeMsg`These cdkd stacks read the outputs of CloudFormation stack ${cfnStackName}, migrated as ` +
          safeMsg`${stackName}; their records name ${cfnStackName} until each deploys again. Deploy each ` +
          `after this import:`,
        ...[...readers].sort(),
      ].join('\n')
    );
  }
  if (unreadable.length > 0) {
    logger.warn(
      safeMsg`Could not read the state of ${unreadable.sort().join(', ')} to check whether it reads the exports of ` +
        safeMsg`CloudFormation stack ${cfnStackName}. If it does, deploy it again after this import, ` +
        safeMsg`so its record names ${stackName}.`
    );
  }
}
