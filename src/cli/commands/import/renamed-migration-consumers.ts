import { canonicalizeRegion } from '../../../utils/aws-partition.js';
import { displaySafe, safeMsg } from '../../../utils/display-safe.js';
import { cdkdRemedy } from '../../../utils/pasteable-command.js';
import type { S3StateBackend } from '../../../state/s3-state-backend.js';
import type { StackState } from '../../../types/state.js';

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

function readsMigratedCfnStack(state: StackState, cfnStackName: string, region: string): boolean {
  return [...(state.imports ?? []), ...(state.outputReads ?? [])].some(
    (entry) =>
      typeof entry?.sourceStack === 'string' &&
      typeof entry.sourceRegion === 'string' &&
      namesMigratedCfnStack(entry.sourceStack, entry.sourceRegion, cfnStackName, region)
  );
}

/**
 * A migration that renames the stack leaves each consumer read recorded under the CloudFormation
 * name, which no record carries afterwards, so a destroy of the new record is not refused until
 * the consumer deploys again (#9199). Warns, naming each such consumer. Never throws.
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
  const consumers: string[] = [];
  const unreadable: string[] = [];
  try {
    const refs = await stateBackend.listStacks();
    await Promise.all(
      refs.map(async (ref) => {
        const refRegion = ref.region ?? baseRegion;
        try {
          const got = await stateBackend.getState(ref.stackName, refRegion, { readOnly: true });
          if (got && readsMigratedCfnStack(got.state, cfnStackName, region)) {
            consumers.push(ref.stackName);
          }
        } catch {
          unreadable.push(`${ref.stackName} (${refRegion})`);
        }
      })
    );
  } catch (err) {
    logger.warn(
      safeMsg`Could not list the cdkd stacks to find consumers of CloudFormation stack ${displaySafe(cfnStackName)} ` +
        safeMsg`(${err instanceof Error ? err.name : typeof err}). A consumer that read its exports before this ` +
        safeMsg`migration records them under ${displaySafe(cfnStackName)}, not ${displaySafe(stackName)}: ` +
        safeMsg`deploy each such consumer again before destroying ${displaySafe(stackName)}.`
    );
    return;
  }
  const remedy = (names: string[]): string =>
    [...new Set(names)]
      .sort()
      .map((name) => `  - ${displaySafe(name)}: ${cdkdRemedy('cdkd deploy', name)}`)
      .join('\n');
  if (consumers.length > 0) {
    logger.warn(
      safeMsg`The migration records this stack as ${displaySafe(stackName)}, but these cdkd stacks read its ` +
        safeMsg`exports or outputs under the CloudFormation stack name ${displaySafe(cfnStackName)}, which no ` +
        safeMsg`record carries afterwards. Until each deploys again, ${cdkdRemedy('cdkd destroy', stackName)} ` +
        `is not refused while it reads them. Deploy each after this import, so its record names the new stack:\n` +
        remedy(consumers)
    );
  }
  if (unreadable.length > 0) {
    logger.warn(
      safeMsg`Could not read the state of ${unreadable.sort().join(', ')} to check whether it reads the exports of ` +
        safeMsg`CloudFormation stack ${displaySafe(cfnStackName)}. If it does, deploy it again after this import, ` +
        safeMsg`so its record names ${displaySafe(stackName)}.`
    );
  }
}
