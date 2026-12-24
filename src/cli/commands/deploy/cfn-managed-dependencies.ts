import {
  DescribeStacksCommand,
  type CloudFormationClient,
  type StackStatus,
} from '@aws-sdk/client-cloudformation';
import { recordHoldsNothing } from '../../../state/record-holds-nothing.js';
import {
  emptyRecordLeftover,
  type EmptyConsumerReader,
  type EmptyRecordLeftover,
} from '../../../state/empty-consumer-record.js';
import { AwsClients } from '../../../utils/aws-clients.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { asIsMessage, safeMsg } from '../../../utils/display-safe.js';
import { pasteableCommand } from '../../../utils/pasteable-command.js';
import { isStackNotFoundError } from '../retire-cfn-stack/resource-tree.js';
import { dependencyWalker, type ClosureStack } from './dependency-closure.js';

/** Whether a stack in this status has resources CloudFormation goes on managing. */
const LIVE_STATUSES: Record<StackStatus, boolean> = {
  CREATE_IN_PROGRESS: true,
  CREATE_COMPLETE: true,
  CREATE_FAILED: false,
  REVIEW_IN_PROGRESS: false,
  ROLLBACK_IN_PROGRESS: false,
  ROLLBACK_FAILED: false,
  ROLLBACK_COMPLETE: false,
  DELETE_IN_PROGRESS: false,
  // CloudFormation was told to remove it, and its outputs may name resources already gone.
  DELETE_FAILED: false,
  DELETE_COMPLETE: false,
  UPDATE_IN_PROGRESS: true,
  UPDATE_COMPLETE_CLEANUP_IN_PROGRESS: true,
  UPDATE_COMPLETE: true,
  UPDATE_FAILED: true,
  UPDATE_ROLLBACK_IN_PROGRESS: true,
  UPDATE_ROLLBACK_FAILED: true,
  UPDATE_ROLLBACK_COMPLETE_CLEANUP_IN_PROGRESS: true,
  UPDATE_ROLLBACK_COMPLETE: true,
  IMPORT_IN_PROGRESS: true,
  IMPORT_COMPLETE: true,
  IMPORT_ROLLBACK_IN_PROGRESS: true,
  IMPORT_ROLLBACK_FAILED: true,
  IMPORT_ROLLBACK_COMPLETE: true,
};

/** A status this build does not know counts as live: the other answer creates a second copy. */
export function isLiveCfnStackStatus(status: string | undefined): boolean {
  if (status === undefined || !Object.hasOwn(LIVE_STATUSES, status)) return true;
  return LIVE_STATUSES[status as StackStatus];
}

type Manager =
  | { by: 'cdkd' | 'nobody' }
  | { by: 'cloudformation'; region: string; leftover: EmptyRecordLeftover | 'unread' | undefined }
  | { by: 'unknown'; region: string; reason: string };

async function liveInCloudFormation(
  client: Pick<CloudFormationClient, 'send'>,
  stackName: string
): Promise<boolean> {
  try {
    const { Stacks } = await client.send(new DescribeStacksCommand({ StackName: stackName }));
    const stack = Stacks?.[0];
    return stack !== undefined && isLiveCfnStackStatus(stack.StackStatus);
  } catch (error) {
    if (isStackNotFoundError(error)) return false;
    throw error;
  }
}

function leftoverNote(
  stackName: string,
  leftover: EmptyRecordLeftover | 'unread' | undefined
): string {
  if (leftover === undefined) return '';
  if (leftover === 'unread') {
    return ' cdkd could not read whether an earlier cdkd deploy of it left a resource behind.';
  }
  const command = (verb: string, flags: string[] = [], name = stackName): string =>
    pasteableCommand(verb, [{ value: name, hole: 'stack' }], flags).command;
  if ('names' in leftover) {
    return safeMsg` An earlier cdkd deploy of it may have created a resource named ${leftover.names.join(', ')} without recording it. If AWS has one that CloudFormation did not create, delete it by hand.`;
  }
  if ('nested' in leftover) {
    return ` An earlier cdkd deploy of it may have left resources in a nested stack. See them with: ${command('cdkd state show', [], leftover.nested)}`;
  }
  switch (leftover.settle) {
    case 'rollback':
      return ` An earlier cdkd deploy of it may have left changes in AWS. Undo them with: ${command('cdkd rollback', ['--revert-failed'])}`;
    case 'destroy':
      return ` An earlier cdkd deploy of it may have left a resource its state does not name. Delete only cdkd's with: ${command('cdkd destroy', ['-e'])}`;
    case 'deploy':
      return ` An earlier cdkd deploy of it may have left a resource, and no state record is left. To find it, run ${command('cdkd deploy')}, which deploys the second copy and takes that resource back, then remove the copy: https://cdkd.dev/mixed-estates/#if-cdkd-already-made-a-second-copy`;
  }
}

export interface DeployStackSelection<T> {
  /** What `cdkd deploy` of the selection deploys: the selection, then its dependencies. */
  stacks: T[];
  /** Dependencies CloudFormation manages, which the deploy leaves alone. */
  leftToCloudFormation: T[];
}

/**
 * The stacks `cdkd deploy` runs for a selection. A dependency cdkd holds nothing of and
 * CloudFormation manages is left out, with what only it needs. A selected stack never is.
 */
export async function selectDeployStacks<T extends ClosureStack>(input: {
  selected: readonly T[];
  allStacks: readonly T[];
  stateBackend: EmptyConsumerReader;
  regionFor: (stackName: string, pinned?: string) => Promise<string>;
  /** False under `--no-cfn-fallback`: neither state nor CloudFormation is asked. */
  cfnFallback: boolean;
  profile?: string | undefined;
  logger: Record<'debug' | 'info' | 'warn', (message: string) => void>;
  /** Called as the lookups start, with every stack the run may deploy. */
  whileAsking?: (stacks: readonly T[]) => void;
}): Promise<DeployStackSelection<T>> {
  const { selected, allStacks, stateBackend, regionFor, logger } = input;
  const walk = dependencyWalker(allStacks);
  const candidates = new Set<T>();
  const all = walk(selected, (dependency) => {
    candidates.add(dependency);
  });

  const managerOf = async (stack: T): Promise<Manager> => {
    let region: string;
    let hasRecord: boolean;
    try {
      region = await regionFor(stack.stackName, stack.region);
      const record = await stateBackend.getState(stack.stackName, region, { readOnly: true });
      if (record && !recordHoldsNothing(record.state)) return { by: 'cdkd' };
      hasRecord = Boolean(record);
    } catch {
      // The stack's own deploy reads the same record and reports the failure.
      return { by: 'cdkd' };
    }
    const clients = new AwsClients({
      region,
      ...(input.profile && { profile: input.profile }),
    });
    try {
      if (!(await liveInCloudFormation(clients.cloudFormation, stack.stackName))) {
        return { by: 'nobody' };
      }
    } catch (error) {
      const { summary, detail } = describeAwsFailure(error);
      logger.debug(safeMsg`DescribeStacks of ${stack.stackName} failed: ${detail}`);
      return { by: 'unknown', region, reason: summary };
    } finally {
      clients.destroy();
    }
    const leftover = await emptyRecordLeftover(
      stateBackend,
      stack.stackName,
      region,
      hasRecord
    ).catch(() => 'unread' as const);
    return { by: 'cloudformation', region, leftover };
  };

  const managers = new Map<T, Manager>();
  if (input.cfnFallback && candidates.size > 0) {
    // Every lookup starts at once, or a chain of dependencies costs one round trip per link.
    const asked = [...candidates].map(
      async (stack) => void managers.set(stack, await managerOf(stack))
    );
    input.whileAsking?.(all);
    await Promise.all(asked);
  }

  const leftToCloudFormation: T[] = [];
  const stacks = walk(selected, (dependency, requiredBy) => {
    const manager = managers.get(dependency);
    if (manager?.by === 'cloudformation') {
      leftToCloudFormation.push(dependency);
      logger.info(
        safeMsg`${dependency.stackName} (${manager.region}) stays with CloudFormation, which manages it: cdkd has no resource of it in its state, so cdkd deploy does not deploy it for ${requiredBy.stackName}. Any value ${requiredBy.stackName} reads from it comes from CloudFormation. To deploy a second copy of it with cdkd, name it on the command line.${asIsMessage(leftoverNote(dependency.stackName, manager.leftover))}`
      );
      return false;
    }
    if (manager?.by === 'unknown') {
      logger.warn(
        safeMsg`Could not check whether CloudFormation manages ${dependency.stackName} (${manager.region}), which ${requiredBy.stackName} depends on. cdkd has no resource of it in its state, so cdkd deploy deploys it; if CloudFormation manages it, that creates a second copy of its resources. Pass -e to deploy only the stacks you name, or grant cloudformation:DescribeStacks. The lookup failed with: ${manager.reason}`
      );
    }
    logger.debug(
      safeMsg`Auto-including dependency stack: ${dependency.stackName} (required by ${requiredBy.stackName})`
    );
    return true;
  });
  return { stacks, leftToCloudFormation };
}
