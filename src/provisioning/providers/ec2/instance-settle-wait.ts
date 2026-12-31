import {
  DescribeIamInstanceProfileAssociationsCommand,
  DescribeInstancesCommand,
  type EC2Client,
  type IamInstanceProfileAssociation,
  type Instance,
  type InstanceMetadataOptionsRequest,
} from '@aws-sdk/client-ec2';
import { startInterruptWatch } from '../../interrupt-watch.js';
import { markNonRetryable } from '../../../deployment/retryable-errors.js';
import {
  enclosingDeadlineRemainingMs,
  sleepWithinDeadline,
} from '../../../deployment/resource-deadline.js';
import type { SecretMasker } from '../../../types/resource.js';
import { failedReadNote, isTransientReadFailure } from '../../status-read-again.js';

/**
 * The calls waited on here answer with a pending state and reads lag; returning early freezes the
 * drift baseline on the old value.
 */

export interface InstanceSettleWaitOptions {
  readonly maskSecrets: SecretMasker;
  readonly debug: (message: string) => void;
  readonly pollMs?: number;
  readonly maxPolls?: number;
}

export interface InstanceSettleSite extends InstanceSettleWaitOptions {
  readonly client: EC2Client;
  readonly logicalId: string;
  readonly instanceId: string;
}

export const INSTANCE_SETTLE_POLL_MS = 1000;
export const INSTANCE_SETTLE_POLLS = 120;
/** Reads right after ModifyInstanceMetadataOptions can show the old options as `applied`. */
export const METADATA_STALE_READ_GRACE_POLLS = 5;

async function pollUntilSettled<T>(
  what: string,
  opts: InstanceSettleWaitOptions,
  read: () => Promise<T>,
  judge: (value: T, poll: number) => 'settled' | 'pending' | Error,
  describeLast: (value: T | undefined) => string
): Promise<void> {
  const { maskSecrets } = opts;
  const pollMs = opts.pollMs ?? INSTANCE_SETTLE_POLL_MS;
  const maxPolls = opts.maxPolls ?? INSTANCE_SETTLE_POLLS;
  if (process.env['CDKD_NO_WAIT'] === 'true') {
    opts.debug(maskSecrets(`Skipping the wait for ${what} (CDKD_NO_WAIT=true)`));
    return;
  }
  const watch = startInterruptWatch(maskSecrets(what));
  let last: T | undefined;
  let unanswered: unknown;
  try {
    for (let poll = 1; poll <= maxPolls; poll++) {
      if (watch.isInterrupted()) throw watch.onInterrupted();
      // The engine's deadline does not cancel this call chain, so check it here.
      if (enclosingDeadlineRemainingMs() <= 0) {
        throw markNonRetryable(
          new Error(
            maskSecrets(
              `The resource timeout expired while waiting for ${what} (last state: ` +
                `${describeLast(last)})${failedReadNote(unanswered)}; the change is not confirmed`
            )
          )
        );
      }
      let verdict: 'settled' | 'pending' | Error = 'pending';
      try {
        last = await read();
        unanswered = undefined;
        verdict = judge(last, poll);
      } catch (error) {
        if (!isTransientReadFailure(error)) throw error;
        unanswered = error;
        opts.debug(
          maskSecrets(
            `A read while waiting for ${what} was throttled or failed server-side; reading again`
          )
        );
      }
      if (verdict === 'settled') return;
      if (verdict instanceof Error) throw markNonRetryable(verdict);
      if (poll === maxPolls) break;
      await sleepWithinDeadline(Math.max(0, Math.min(pollMs, enclosingDeadlineRemainingMs())));
    }
  } finally {
    watch.dispose();
  }
  throw markNonRetryable(
    new Error(
      maskSecrets(
        `Timed out waiting for ${what}: still ${describeLast(last)} after ` +
          `${(maxPolls * pollMs) / 1000} seconds${failedReadNote(unanswered)}; the change is not confirmed`
      )
    )
  );
}

async function describeInstance(
  client: EC2Client,
  instanceId: string
): Promise<Instance | undefined> {
  const resp = await client.send(new DescribeInstancesCommand({ InstanceIds: [instanceId] }));
  return resp.Reservations?.[0]?.Instances?.[0];
}

export async function waitForInstanceMonitoringSettled(
  opts: InstanceSettleSite,
  enabled: boolean
): Promise<void> {
  const { client, logicalId, instanceId } = opts;
  const expected = enabled ? 'enabled' : 'disabled';
  await pollUntilSettled(
    `detailed monitoring on EC2 Instance ${logicalId} (${instanceId}) to read ${expected}`,
    opts,
    () => describeInstance(client, instanceId),
    (instance) => (instance?.Monitoring?.State === expected ? 'settled' : 'pending'),
    (instance) => instance?.Monitoring?.State ?? 'none read'
  );
}

export async function waitForInstanceMetadataOptionsSettled(
  opts: InstanceSettleSite,
  requested: InstanceMetadataOptionsRequest
): Promise<void> {
  const { client, logicalId, instanceId } = opts;
  type Scalars = Record<string, string | number | undefined>;
  const sent = requested as Scalars;
  await pollUntilSettled(
    `the metadata options of EC2 Instance ${logicalId} (${instanceId}) to read applied`,
    opts,
    () => describeInstance(client, instanceId),
    (instance, poll) => {
      const md = instance?.MetadataOptions as Scalars | undefined;
      if (md?.['State'] !== 'applied') return 'pending';
      const matches = Object.keys(sent).every(
        (k) => sent[k] === undefined || String(md[k]) === String(sent[k])
      );
      return matches || poll > METADATA_STALE_READ_GRACE_POLLS ? 'settled' : 'pending';
    },
    (instance) => instance?.MetadataOptions?.State ?? 'none read'
  );
}

export type InstanceProfileAssociationTarget =
  | {
      readonly kind: 'associated';
      readonly associationId?: string | undefined;
      readonly arn?: string | undefined;
      readonly name?: string | undefined;
    }
  | {
      readonly kind: 'disassociated';
      readonly associationId: string;
    };

function profileMatches(
  a: IamInstanceProfileAssociation,
  arn: string | undefined,
  name: string | undefined
): boolean {
  const live = a.IamInstanceProfile?.Arn;
  if (live === undefined) return false;
  if (arn !== undefined) return live === arn;
  return name !== undefined && live.endsWith(`/${name}`);
}

export async function waitForInstanceProfileAssociationSettled(
  opts: InstanceSettleSite,
  target: InstanceProfileAssociationTarget
): Promise<void> {
  const { client, logicalId, instanceId } = opts;
  const find = (list: readonly IamInstanceProfileAssociation[]) =>
    target.associationId !== undefined
      ? list.find((a) => a.AssociationId === target.associationId)
      : target.kind === 'associated'
        ? (list.find(
            (a) => profileMatches(a, target.arn, target.name) && a.State !== 'disassociated'
          ) ?? list.find((a) => profileMatches(a, target.arn, target.name)))
        : undefined;
  const what =
    `the IAM instance profile association of EC2 Instance ${logicalId} (${instanceId}) ` +
    `to read ${target.kind}`;
  await pollUntilSettled(
    what,
    opts,
    async () =>
      find(
        (
          await client.send(
            new DescribeIamInstanceProfileAssociationsCommand({
              Filters: [{ Name: 'instance-id', Values: [instanceId] }],
            })
          )
        ).IamInstanceProfileAssociations ?? []
      ),
    (assoc) => {
      const state = assoc?.State;
      if (target.kind === 'disassociated') {
        return state === undefined || state === 'disassociated' ? 'settled' : 'pending';
      }
      if (state === 'associated') return 'settled';
      if (state === 'disassociated') {
        return new Error(
          opts.maskSecrets(
            `The IAM instance profile association of EC2 Instance ${logicalId} (${instanceId}) ` +
              `settled as disassociated, expected associated; the profile is not bound`
          )
        );
      }
      return 'pending';
    },
    (assoc) => assoc?.State ?? 'absent'
  );
}
