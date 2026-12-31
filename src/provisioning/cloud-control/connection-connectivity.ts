/**
 * EventBridge clears a connection's private endpoint only when its ARN is sent empty, which Cloud
 * Control's model validation refuses, as it refuses a patch without the read-only association ARN.
 */
import type {
  ConnectionAuthorizationType,
  UpdateConnectionCommandInput,
} from '@aws-sdk/client-eventbridge';
import { deadlineSleep, throwIfDeadlineExpired } from '../../deployment/resource-deadline.js';
import type { UpdateContext } from '../../types/resource.js';
import { ambientClientDefaults } from '../../utils/ambient-client-defaults.js';
import { canonicalizeRegion } from '../../utils/aws-partition.js';
import { ProvisioningError } from '../../utils/error-handler.js';
import { getLogger } from '../../utils/logger.js';
import { coerceCfnBoolean } from '../config-shape.js';
import { InterruptedWaitError } from '../interrupt-watch.js';
import type { JsonPatchOp } from '../json-patch-generator.js';
import { waitUnlessInterrupted } from './handler-settle.js';
import type { ServiceStepResult } from './omics-workflow-update.js';
import type { UpdateLiveModel } from './update-live-read.js';
import { waitReads } from '../status-read-again.js';

type Model = Record<string, unknown>;

export const CONNECTION_TYPE = 'AWS::Events::Connection';
const PROPERTY = 'InvocationConnectivityParameters';
const PATH = `/${PROPERTY}`;
const KEY_PATH = '/KmsKeyIdentifier';
const USABLE_STATES: ReadonlySet<string> = new Set(['ACTIVE', 'AUTHORIZED']);
const FAILED_STATES: ReadonlySet<string> = new Set(['DEAUTHORIZED', 'FAILED_CONNECTIVITY']);
/** What one UpdateConnection call writes beside the endpoint. */
const WRITTEN_BESIDE = ['AuthorizationType', 'AuthParameters', 'Description', 'KmsKeyIdentifier'];
const POLL_MS = 5000;
const POLLS = 36;
const WAITING = 'the wait for the connection to leave its endpoint';

/** The template may spell the flag as a string, which the service API refuses. */
function withBooleanFlags(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withBooleanFlags);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, member]) => [
      key,
      key === 'IsValueSecret' ? (coerceCfnBoolean(member) ?? member) : withBooleanFlags(member),
    ])
  );
}

/**
 * Runs before Cloud Control's part of the update and takes its own op out of `patch`, so the model
 * Cloud Control patches next no longer holds the block.
 */
export async function clearConnectionConnectivity(input: {
  logicalId: string;
  physicalId: string;
  desired: Model;
  patch: JsonPatchOp[];
  context: UpdateContext | undefined;
  live: UpdateLiveModel;
  region: () => Promise<string | undefined>;
}): Promise<ServiceStepResult | undefined> {
  const { logicalId, physicalId, desired, patch, context, live } = input;
  const at = patch.findIndex((op) => op.op === 'remove' && op.path === PATH);
  if (at === -1) return undefined;
  const fail = (message: string): never => {
    throw new ProvisioningError(message, CONNECTION_TYPE, logicalId, physicalId);
  };
  const region = canonicalizeRegion((await input.region())?.trim());
  if (!region) {
    return fail(
      `Cannot remove ${PROPERTY}: no region for the EventBridge call. Set the stack region and retry.`
    );
  }
  const { EventBridgeClient, DescribeConnectionCommand, UpdateConnectionCommand } =
    await import('@aws-sdk/client-eventbridge');
  let keyGone = false;
  const reads = waitReads(getLogger(), `Connection ${logicalId}`, 'ends-on-interrupt');
  const client = new EventBridgeClient({ ...ambientClientDefaults(), region });
  try {
    const held = await client.send(new DescribeConnectionCommand({ Name: physicalId }));
    const clears = held.InvocationConnectivityParameters !== undefined;
    if (clears) {
      throwIfDeadlineExpired();
      // Before the call: a rollback after it must send each of these back.
      const moved = new Set(patch.map((op) => op.path.split('/')[1]));
      for (const key of [PROPERTY, ...WRITTEN_BESIDE.filter((k) => moved.has(k))]) {
        context?.markUnsettled?.(key);
      }
      await client.send(
        new UpdateConnectionCommand({
          Name: physicalId,
          // The template's whole update, as CloudFormation sends it: a new secret must not be
          // stored under the old key. Cloud Control is sent the rest of the patch right after.
          AuthorizationType: desired['AuthorizationType'] as ConnectionAuthorizationType,
          AuthParameters: withBooleanFlags(
            desired['AuthParameters']
          ) as UpdateConnectionCommandInput['AuthParameters'],
          Description: (desired['Description'] as string | undefined) ?? held.Description,
          // Removed from the template: an empty string is EventBridge's own key.
          KmsKeyIdentifier:
            (desired['KmsKeyIdentifier'] as string | undefined) ??
            (moved.has('KmsKeyIdentifier') ? '' : held.KmsKeyIdentifier),
          InvocationConnectivityParameters: {
            ResourceParameters: { ResourceConfigurationArn: '' },
          },
        })
      );
      live.invalidate();
    }
    // Also after an earlier attempt's call: it may still be settling.
    const describe = () => client.send(new DescribeConnectionCommand({ Name: physicalId }));
    let read = clears ? await reads.next(describe) : held;
    let now = held;
    let failed = false;
    for (let poll = 0; ; poll++) {
      now = read ?? now;
      const state = now.ConnectionState ?? '';
      if (read && now.InvocationConnectivityParameters === undefined) {
        if (USABLE_STATES.has(state)) break;
        if (FAILED_STATES.has(state)) {
          // Not this call's doing: Cloud Control sends the authorization again, which may repair it.
          if (!clears) break;
          // One such answer may be a step on the way to a new authorization.
          if (failed) {
            return fail(
              `EventBridge removed ${PROPERTY} but left the connection ${state}. Check its authorization parameters and retry the deploy.`
            );
          }
          failed = true;
        }
      }
      if (poll === POLLS) {
        return fail(
          `EventBridge did not confirm the removal of ${PROPERTY}${reads.note()}. Check the connection and retry the deploy.`
        );
      }
      if (!(await waitUnlessInterrupted(deadlineSleep, POLL_MS, WAITING))) {
        throw new InterruptedWaitError(WAITING);
      }
      read = await reads.next(describe);
    }
    keyGone = !now.KmsKeyIdentifier;
  } finally {
    client.destroy();
  }
  throwIfDeadlineExpired();
  // This call or an earlier attempt's removed the key too, and a patch may not remove
  // what the model lacks.
  const done = patch.filter(
    (op) => op.op === 'remove' && (op.path === PATH || (keyGone && op.path === KEY_PATH))
  );
  for (const op of done) patch.splice(patch.indexOf(op), 1);
  if (patch.length > 0) return undefined;
  const model = await live.readRequired('confirm the connection update', true);
  return { ...(model !== undefined && { model }), sent: true, written: [] };
}
