import {
  DescribeInstancesCommand,
  StartInstancesCommand,
  type EC2Client,
} from '@aws-sdk/client-ec2';
import { isDeepStrictEqual } from 'node:util';
import {
  continueAfterDeadline,
  deadlineSleep,
  enclosingDeadlineExpired,
} from '../../deployment/resource-deadline.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import { safeMsg } from '../../utils/display-safe.js';
import { isInterruptedWaitError } from '../interrupt-watch.js';
import { isWaitAbandonedError } from '../wait-abandoned.js';
import { waitReads } from '../status-read-again.js';

type Bag = Record<string, unknown>;

/**
 * Members whose change can make Cloud Control's handler stop the instance; a listed key only costs
 * one state read.
 */
export const CC_INSTANCE_STOP_KEYS: readonly string[] = [
  'Affinity',
  'EbsOptimized',
  'HostId',
  'HostResourceGroupArn',
  'InstanceType',
  'KernelId',
  'PrivateDnsNameOptions',
  'RamdiskId',
  'Tenancy',
  'UserData',
];

export function changesInstanceStopKey(properties: Bag, previousProperties: Bag): boolean {
  return CC_INSTANCE_STOP_KEYS.some(
    (key) => !isDeepStrictEqual(properties[key], previousProperties[key])
  );
}

export interface InstanceRestartSite {
  logicalId: string;
  physicalId: string;
  ec2: () => Promise<EC2Client>;
  warn: (message: string) => void;
  debug: (message: string) => void;
  sleep?: (ms: number) => Promise<void>;
}

const POLL_MS = 5_000;
const WAIT_CAP_MS = 5 * 60_000;

async function stateOf(client: EC2Client, id: string): Promise<string | undefined> {
  const response = await client.send(new DescribeInstancesCommand({ InstanceIds: [id] }));
  return response.Reservations?.[0]?.Instances?.[0]?.State?.Name;
}

async function waitWhile(
  client: EC2Client,
  site: InstanceRestartSite,
  transient: string
): Promise<{ state: string | undefined; unread: string }> {
  const sleep = site.sleep ?? ((ms: number) => deadlineSleep(ms));
  const reads = waitReads(site, site.logicalId, undefined, false);
  const readState = () => reads.answer(() => stateOf(client, site.physicalId));
  let read = await readState();
  let state = read?.value;
  for (let waited = 0; (!read || state === transient) && waited < WAIT_CAP_MS; waited += POLL_MS) {
    await sleep(POLL_MS);
    read = await readState();
    if (read) state = read.value;
  }
  return { state, unread: reads.note() };
}

/**
 * The handler may stop the instance and then fail without restarting it, so restart one that was
 * running before.
 */
export async function withFailedStopRestarted<T>(
  site: InstanceRestartSite,
  run: () => Promise<T>
): Promise<T> {
  let client: EC2Client;
  let before: string | undefined;
  try {
    client = await site.ec2();
    before = await stateOf(client, site.physicalId);
  } catch (err) {
    site.debug(
      safeMsg`${site.logicalId}: no instance state read before the update (${describeAwsFailure(err).summary}); a stop it leaves is not undone`
    );
    return run();
  }
  if (before !== 'running') return run();
  try {
    return await run();
  } catch (error) {
    // An abandoned wait may leave the handler still working on the instance; starting it would
    // race that work.
    if (
      !isInterruptedWaitError(error) &&
      !isWaitAbandonedError(error) &&
      !enclosingDeadlineExpired()
    ) {
      // A started restart must finish past --resource-timeout, or the instance stays stopped.
      await continueAfterDeadline(() => restartIfStopped(client, site));
    }
    throw error;
  }
}

async function restartIfStopped(client: EC2Client, site: InstanceRestartSite): Promise<void> {
  const { logicalId, physicalId } = site;
  const command = `aws ec2 start-instances --instance-ids ${physicalId}`;
  try {
    const { state, unread } = await waitWhile(client, site, 'stopping');
    if (unread !== '') {
      site.warn(
        safeMsg`${logicalId}: the failed update may have stopped instance ${physicalId}, and cdkd could not read its state${unread}, so it did not start it again. If it is stopped, start it with: ${command}`
      );
      return;
    }
    if (state === 'stopping') {
      site.warn(
        safeMsg`${logicalId}: the failed update is stopping instance ${physicalId}, and it did not finish stopping within ${WAIT_CAP_MS / 60_000} minutes, so cdkd did not start it again. Once it is stopped, start it with: ${command}`
      );
      return;
    }
    if (state !== 'stopped') return;
    await client.send(new StartInstancesCommand({ InstanceIds: [physicalId] }));
    const { state: after, unread: unreadAfter } = await waitWhile(client, site, 'pending');
    if (after === 'running') {
      site.warn(
        safeMsg`${logicalId}: the failed update had stopped instance ${physicalId}; cdkd started it again, as CloudFormation's rollback does.`
      );
    } else {
      site.warn(
        safeMsg`${logicalId}: the failed update had stopped instance ${physicalId}; cdkd started it again, but it reads ${after ?? 'no state'} rather than running${unreadAfter}. Check it, and start it with: ${command}`
      );
    }
  } catch (err) {
    site.warn(
      safeMsg`${logicalId}: the failed update stopped instance ${physicalId}, and starting it again failed (${describeAwsFailure(err).summary}). Start it with: ${command}`
    );
  }
}
