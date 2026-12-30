import { isDeepStrictEqual } from 'node:util';
import { markNonRetryable } from '../../deployment/retryable-errors.js';
import { deadlineSleep, throwIfDeadlineExpired } from '../../deployment/resource-deadline.js';
import type { ResourceUpdateResult, UpdateContext } from '../../types/resource.js';
import { ambientClientDefaults } from '../../utils/ambient-client-defaults.js';
import { canonicalizeRegion } from '../../utils/aws-partition.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import { displaySafe, safeMsg } from '../../utils/display-safe.js';
import { ProvisioningError } from '../../utils/error-handler.js';
import { InterruptedWaitError } from '../interrupt-watch.js';
import { maskerOrIdentity } from '../masked-retry-logger.js';
import { isRedactedRecordedValue } from '../redacted-delete-address.js';
import { maskCallerIdentity } from './caller-identity.js';
import { waitUnlessInterrupted } from './handler-settle.js';
import { UNREVIEWED_LIST_SHRINKS } from './list-shrink-verdicts.js';
import {
  STACK_SET_GROUPS,
  STACK_SET_TYPE,
  deleteDroppedStackInstances,
} from './stack-set-instances.js';

/**
 * Cloud Control builds the previous model from its own read, which omits write-only lists, so a
 * handler that removes the entries missing from the new list sees none to remove.
 */

type Bag = Readonly<Record<string, unknown>>;

interface RemovalInput {
  region: string;
  physicalId: string;
  previous: Bag;
  desired: Bag;
  dropped: (property: string) => string[];
  /** Live entries no list names, reported when a recorded entry is redacted: one may be it. */
  reportUnnamed: (property: string, live: () => Promise<string[]>) => Promise<void>;
  warn: (message: string) => void;
}

const POLL_MS = 2_000;
const POLLS = 150;

export function droppedEntries(previous: unknown, desired: unknown): unknown[] {
  if (!Array.isArray(previous)) return [];
  const kept: unknown[] = Array.isArray(desired) ? desired : [];
  return previous.filter(
    (entry) =>
      entry !== null && entry !== undefined && !kept.some((k) => isDeepStrictEqual(k, entry))
  );
}

async function until(what: string, settled: () => Promise<boolean>): Promise<void> {
  for (let poll = 0; !(await settled()); poll++) {
    if (poll === POLLS) {
      throw markNonRetryable(
        new Error(safeMsg`AWS accepted ${what} but did not finish it in time. Retry the deploy.`)
      );
    }
    const waiting = `the wait for ${what}`;
    if (!(await waitUnlessInterrupted(deadlineSleep, POLL_MS, waiting))) {
      throw new InterruptedWaitError(waiting);
    }
    throwIfDeadlineExpired();
  }
}

const SHARE_ASSOCIATIONS = [
  ['ResourceArns', 'resourceArns', 'RESOURCE'],
  ['Principals', 'principals', 'PRINCIPAL'],
  ['Sources', 'sources', 'SOURCE'],
] as const;

/** An association AWS already ended, or never made. */
const NOT_SHARED: ReadonlySet<string | undefined> = new Set(['DISASSOCIATED', 'FAILED']);

async function disassociateFromShare(input: RemovalInput): Promise<void> {
  const { RAMClient, DisassociateResourceShareCommand, GetResourceShareAssociationsCommand } =
    await import('@aws-sdk/client-ram');
  const client = new RAMClient({ ...ambientClientDefaults(), region: input.region });
  const share = input.physicalId;
  try {
    const stillShared = async (
      associationType: 'RESOURCE' | 'PRINCIPAL' | 'SOURCE',
      entities?: readonly string[]
    ): Promise<{ entity: string; ending: boolean }[]> => {
      const held: { entity: string; ending: boolean }[] = [];
      let nextToken: string | undefined;
      do {
        const page = await client.send(
          new GetResourceShareAssociationsCommand({
            associationType,
            resourceShareArns: [share],
            ...(nextToken !== undefined && { nextToken }),
          })
        );
        for (const { associatedEntity: entity, status } of page.resourceShareAssociations ?? []) {
          if (
            entity === undefined ||
            entities?.includes(entity) === false ||
            NOT_SHARED.has(status)
          )
            continue;
          held.push({ entity, ending: status === 'DISASSOCIATING' });
        }
        nextToken = page.nextToken;
      } while (nextToken !== undefined);
      return held;
    };
    for (const [property, member, type] of SHARE_ASSOCIATIONS) {
      const dropped = input.dropped(property);
      await input.reportUnnamed(property, async () =>
        (await stillShared(type)).filter((h) => !h.ending).map((h) => h.entity)
      );
      if (dropped.length === 0) continue;
      const send = (await stillShared(type, dropped)).filter((h) => !h.ending).map((h) => h.entity);
      if (send.length > 0) {
        throwIfDeadlineExpired();
        await client.send(
          new DisassociateResourceShareCommand({ resourceShareArn: share, [member]: send })
        );
      }
      await until(
        `ending the sharing (${property})`,
        async () => (await stillShared(type, dropped)).length === 0
      );
    }
  } finally {
    client.destroy();
  }
}

async function removeKeyReplicas(input: RemovalInput): Promise<void> {
  const { PaymentCryptographyClient, GetKeyCommand, RemoveKeyReplicationRegionsCommand } =
    await import('@aws-sdk/client-payment-cryptography');
  const client = new PaymentCryptographyClient({
    ...ambientClientDefaults(),
    region: input.region,
  });
  const KeyIdentifier = input.physicalId;
  try {
    const dropped = input.dropped('ReplicationRegions');
    const replicas = async (): Promise<{ region: string; ending: boolean }[]> => {
      const { Key } = await client.send(new GetKeyCommand({ KeyIdentifier }));
      return Object.entries(Key?.ReplicationStatus ?? {}).map(([region, { Status }]) => ({
        region,
        ending: Status === 'DELETE_IN_PROGRESS',
      }));
    };
    const held = async (): Promise<{ region: string; ending: boolean }[]> =>
      (await replicas()).filter(({ region }) => dropped.includes(region));
    await input.reportUnnamed('ReplicationRegions', async () =>
      (await replicas()).filter((r) => !r.ending).map((r) => r.region)
    );
    if (dropped.length === 0) return;
    const what = 'removing the key replicas';
    // An earlier attempt may have started removing some of them.
    await until(what, async () => !(await held()).some((r) => r.ending));
    const ReplicationRegions = (await held()).map((r) => r.region);
    if (ReplicationRegions.length === 0) return;
    throwIfDeadlineExpired();
    await client.send(
      new RemoveKeyReplicationRegionsCommand({ KeyIdentifier, ReplicationRegions })
    );
    await until(what, async () => (await held()).length === 0);
  } finally {
    client.destroy();
  }
}

interface RemovalStep {
  readonly properties: readonly string[];
  readonly permissions: string;
  readonly run: (input: RemovalInput) => Promise<void>;
}

export const LIST_ENTRY_REMOVALS: ReadonlyMap<string, RemovalStep> = new Map([
  [
    'AWS::RAM::ResourceShare',
    {
      properties: ['ResourceArns', 'Principals', 'Sources'],
      permissions: 'ram:GetResourceShareAssociations and ram:DisassociateResourceShare',
      run: disassociateFromShare,
    },
  ],
  [
    'AWS::PaymentCryptography::Key',
    {
      properties: ['ReplicationRegions'],
      permissions:
        'payment-cryptography:GetKey and payment-cryptography:RemoveKeyReplicationRegions',
      run: removeKeyReplicas,
    },
  ],
  [
    STACK_SET_TYPE,
    {
      properties: [STACK_SET_GROUPS],
      permissions:
        'cloudformation:ListStackInstances, cloudformation:DeleteStackInstances, ' +
        'cloudformation:DescribeStackSetOperation and cloudformation:ListStackSetOperationResults',
      run: deleteDroppedStackInstances,
    },
  ],
]);

/**
 * Every entry an update may have sent. After a failed update `previous` is AWS's own read, which
 * never holds the list.
 */
function sentEntries(
  property: string,
  previous: Bag,
  context: UpdateContext | undefined
): unknown[] {
  const unsettled = context?.unsettledProperties?.has(property) === true;
  const sides = [
    previous,
    ...(unsettled
      ? [
          context?.unsettledRecordedValues,
          context?.unsettledForwardValues,
          ...(context?.sentByFailedUpdates ?? []),
        ]
      : []),
  ];
  return sides.flatMap((side) => (Array.isArray(side?.[property]) ? side[property] : []));
}

export async function removeDroppedListEntries(
  resourceType: string,
  previous: Bag,
  desired: Bag,
  step: {
    logicalId: string;
    physicalId: string;
    context: UpdateContext | undefined;
    result: ResourceUpdateResult;
    region: () => Promise<string | undefined>;
    warn: (message: string) => void;
  }
): Promise<ResourceUpdateResult> {
  const { logicalId, physicalId, context } = step;
  const dropped = (property: string): unknown[] => {
    // A drift revert sends AWS's own read, which never holds the list: absent there means unread.
    if (context?.desiredFromAwsReadback === true && !Array.isArray(desired[property])) return [];
    return droppedEntries(sentEntries(property, previous, context), desired[property]);
  };
  const shrunk = (properties: readonly string[]): string[] =>
    properties.filter((property) => dropped(property).length > 0);

  const unreviewed = shrunk(UNREVIEWED_LIST_SHRINKS.get(resourceType) ?? []).filter((property) =>
    Array.isArray(desired[property])
  );
  for (const property of unreviewed) {
    step.warn(
      safeMsg`${logicalId} (${resourceType}): entries were taken out of ${property}, which AWS does not report back. ` +
        'cdkd sent the shorter list but cannot tell whether AWS dropped the entries, and cdkd drift does not show it. Check the resource in AWS.'
    );
  }

  const row = LIST_ENTRY_REMOVALS.get(resourceType);
  const properties = shrunk(row?.properties ?? []);
  if (row === undefined || properties.length === 0) return step.result;

  const failure = (detail: string, cause?: unknown): ProvisioningError =>
    new ProvisioningError(
      safeMsg`${logicalId}: the update was applied, but removing what the template dropped from ${properties.join(', ')} failed: ` +
        detail,
      resourceType,
      logicalId,
      physicalId,
      cause instanceof Error ? cause : undefined
    );
  const region = canonicalizeRegion((await step.region())?.trim());
  if (!region) {
    throw failure('cdkd found no region for the call. Set the stack region and retry.');
  }
  // The update landed, so should the removal fail, the record is behind on every key it changed.
  for (const property of new Set([...Object.keys(previous), ...Object.keys(desired)])) {
    if (!isDeepStrictEqual(previous[property], desired[property]))
      context?.markUnsettled?.(property);
  }
  for (const property of properties) context?.markUnsettled?.(property);
  try {
    await row.run({
      region,
      physicalId,
      previous: {
        ...previous,
        ...Object.fromEntries(properties.map((p) => [p, sentEntries(p, previous, context)])),
      },
      desired,
      dropped: (property) => [
        ...new Set(
          dropped(property)
            .filter((entry) => !isRedactedRecordedValue(entry))
            .map(String)
        ),
      ],
      reportUnnamed: async (property, live) => {
        const known = sentEntries(property, previous, context);
        if (!dropped(property).some(isRedactedRecordedValue)) return;
        const named = [...known, ...((desired[property] as unknown[] | undefined) ?? [])].map(
          String
        );
        const unnamed = (await live()).filter((entry) => !named.includes(entry));
        if (unnamed.length === 0) return;
        step.warn(
          safeMsg`${logicalId} (${resourceType}): AWS holds ${unnamed.length} entries of ${property} that the template does not name. ` +
            'cdkd redacted a recorded entry because it came from a secret, so it cannot tell whether these are the ones you took out. Check them in AWS.'
        );
      },
      warn: step.warn,
    });
  } catch (error) {
    // Only what AWS answered: cdkd's own errors keep their class.
    if ((error as { $metadata?: unknown } | undefined)?.$metadata === undefined) throw error;
    const detail = maskerOrIdentity(context?.maskSecrets)(
      maskCallerIdentity(displaySafe(describeAwsFailure(error).detail))
    );
    const denied = /^AccessDenied|^UnauthorizedOperation/.test(
      (error as { name?: string }).name ?? ''
    );
    const wrapped = failure(
      denied ? `${detail}. Allow ${row.permissions}, then retry.` : `${detail}. Retry the deploy.`,
      error
    );
    // The caller's own permission: its wording would otherwise retry as IAM propagation.
    throw denied ? markNonRetryable(wrapped) : wrapped;
  }
  const result = { ...step.result };
  delete result.sentNothing;
  return result;
}
