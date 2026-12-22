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

type Bag = Record<string, unknown>;

/**
 * go-to-k/cdkd#8707: the `AWS::EC2::Instance` members whose change can make
 * Cloud Control's handler stop the instance. MEASURED (us-east-1,
 * 2026-12-20, a throwaway Cloud Control t3.micro): `InstanceType`, `UserData`
 * and an `EbsOptimized` removal stopped it (the first two then started it
 * again); `Tags`, `Monitoring` and `Volumes` changes did not. Lane 02 of the
 * #8040 batch 11 run saw an `Affinity` removal stop it. The rest are the
 * SDK route's stop members (`instanceStopMembers`) plus the other placement
 * members, listed so a change of any of them pays the one state read.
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

/** Whether the update changes a member that can stop the instance. */
export function changesInstanceStopKey(properties: Bag, previousProperties: Bag): boolean {
  return CC_INSTANCE_STOP_KEYS.some(
    (key) => !isDeepStrictEqual(properties[key], previousProperties[key])
  );
}

export interface InstanceRestartSite {
  logicalId: string;
  physicalId: string;
  /** The EC2 client in the Cloud Control client's region. */
  ec2: () => Promise<EC2Client>;
  warn: (message: string) => void;
  debug: (message: string) => void;
  /** Injected in tests. */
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
): Promise<string | undefined> {
  const sleep = site.sleep ?? ((ms: number) => deadlineSleep(ms));
  let state = await stateOf(client, site.physicalId);
  for (let waited = 0; state === transient && waited < WAIT_CAP_MS; waited += POLL_MS) {
    await sleep(POLL_MS);
    state = await stateOf(client, site.physicalId);
  }
  return state;
}

/**
 * Run a Cloud Control update of an instance whose change can stop it
 * ({@link changesInstanceStopKey}); when it FAILS and leaves an instance that
 * was `running` before it `stopping` / `stopped`, start it again and wait for
 * `running`, then rethrow the update's error.
 *
 * The handler stops the instance for such a change and, when AWS refuses the
 * change (`No attributes specified` for an `EbsOptimized` removal, measured),
 * fails without starting it: the instance stayed `stopped` through cdkd's
 * rollback until a later deploy. CloudFormation's rollback ended it `running`
 * (lane 02, both refusals). The SDK route already starts it again
 * (`instance-apply.ts`). An interrupted update, an abandoned wait or an
 * expired deadline is left alone, as there: the handler may still be working.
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
    // An abandoned wait leaves the handler possibly still working on the
    // stopped instance: starting it would race that work.
    if (
      !isInterruptedWaitError(error) &&
      !isWaitAbandonedError(error) &&
      !enclosingDeadlineExpired()
    ) {
      // go-to-k/cdkd#8837: a restart that started finishes past the
      // --resource-timeout, or the instance stays stopped.
      await continueAfterDeadline(() => restartIfStopped(client, site));
    }
    throw error;
  }
}

async function restartIfStopped(client: EC2Client, site: InstanceRestartSite): Promise<void> {
  const { logicalId, physicalId } = site;
  const command = `aws ec2 start-instances --instance-ids ${physicalId}`;
  try {
    const state = await waitWhile(client, site, 'stopping');
    if (state === 'stopping') {
      site.warn(
        safeMsg`${logicalId}: the failed update is stopping instance ${physicalId}, and it did not finish stopping within ${WAIT_CAP_MS / 60_000} minutes, so cdkd did not start it again. Once it is stopped, start it with: ${command}`
      );
      return;
    }
    if (state !== 'stopped') return;
    await client.send(new StartInstancesCommand({ InstanceIds: [physicalId] }));
    const after = await waitWhile(client, site, 'pending');
    if (after === 'running') {
      site.warn(
        safeMsg`${logicalId}: the failed update had stopped instance ${physicalId}; cdkd started it again, as CloudFormation's rollback does.`
      );
    } else {
      site.warn(
        safeMsg`${logicalId}: the failed update had stopped instance ${physicalId}; cdkd started it again, but it reads ${after ?? 'no state'} rather than running. Check it, and start it with: ${command}`
      );
    }
  } catch (err) {
    site.warn(
      safeMsg`${logicalId}: the failed update stopped instance ${physicalId}, and starting it again failed (${describeAwsFailure(err).summary}). Start it with: ${command}`
    );
  }
}
