/**
 * EventBridge clears a connection's private endpoint only when its ARN is sent empty, which Cloud
 * Control's model validation refuses, as it refuses a patch without the read-only association ARN.
 */
import type {
  ConnectionAuthorizationType,
  UpdateConnectionCommandInput,
} from '@aws-sdk/client-eventbridge';
import { deadlineSleep } from '../../deployment/resource-deadline.js';
import type { UpdateContext } from '../../types/resource.js';
import { ambientClientDefaults } from '../../utils/ambient-client-defaults.js';
import { canonicalizeRegion } from '../../utils/aws-partition.js';
import { ProvisioningError } from '../../utils/error-handler.js';
import { coerceCfnBoolean } from '../config-shape.js';
import type { JsonPatchOp } from '../json-patch-generator.js';
import { waitUnlessInterrupted } from './handler-settle.js';
import type { ServiceStepResult } from './omics-workflow-update.js';
import type { UpdateLiveModel } from './update-live-read.js';

type Model = Record<string, unknown>;

export const CONNECTION_TYPE = 'AWS::Events::Connection';
const PROPERTY = 'InvocationConnectivityParameters';
const PATH = `/${PROPERTY}`;
const MOVING_STATES: ReadonlySet<string> = new Set([
  'CREATING',
  'UPDATING',
  'AUTHORIZING',
  'DEAUTHORIZING',
]);
const POLL_MS = 5000;
const POLLS = 36;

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
  const client = new EventBridgeClient({ ...ambientClientDefaults(), region });
  try {
    const held = await client.send(new DescribeConnectionCommand({ Name: physicalId }));
    if (held.InvocationConnectivityParameters !== undefined) {
      context?.markUnsettled?.(PROPERTY);
      await client.send(
        new UpdateConnectionCommand({
          Name: physicalId,
          // The API needs the authorization beside the change. The template's own is what
          // CloudFormation sends, and what Cloud Control is sent right after.
          AuthorizationType: desired['AuthorizationType'] as ConnectionAuthorizationType,
          AuthParameters: withBooleanFlags(
            desired['AuthParameters']
          ) as UpdateConnectionCommandInput['AuthParameters'],
          Description: held.Description,
          KmsKeyIdentifier: held.KmsKeyIdentifier,
          InvocationConnectivityParameters: {
            ResourceParameters: { ResourceConfigurationArn: '' },
          },
        })
      );
      live.invalidate();
      for (let poll = 0; ; poll++) {
        const now = await client.send(new DescribeConnectionCommand({ Name: physicalId }));
        const settled = !MOVING_STATES.has(now.ConnectionState ?? '');
        if (settled && now.InvocationConnectivityParameters === undefined) break;
        if (
          poll === POLLS ||
          !(await waitUnlessInterrupted(
            deadlineSleep,
            POLL_MS,
            'the connection to leave its endpoint'
          ))
        ) {
          return fail(
            `EventBridge did not confirm the removal of ${PROPERTY}. Check the connection and retry the deploy.`
          );
        }
      }
    }
  } finally {
    client.destroy();
  }
  patch.splice(at, 1);
  if (patch.length > 0) return undefined;
  const model = await live.readRequired('confirm the connection update', true);
  return { ...(model !== undefined && { model }), sent: true, written: [] };
}
