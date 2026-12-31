import { isDeepStrictEqual } from 'node:util';
import { GetResourceCommand, type CloudControlClient } from '@aws-sdk/client-cloudcontrol';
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
import { getLogger } from '../../utils/logger.js';
import { waitReads } from '../status-read-again.js';
import { waitUnlessInterrupted } from './handler-settle.js';
import { UNREVIEWED_LIST_SHRINKS } from './list-shrink-verdicts.js';
import {
  STACK_SET_GROUPS,
  STACK_SET_TYPE,
  deleteDroppedStackInstances,
} from './stack-set-instances.js';
import {
  BOT_ALIAS_TAGS,
  CANARY_REPLICAS,
  untagCanaryReplicas,
  untagTestBotAlias,
} from './tag-entry-removals.js';

/**
 * Cloud Control builds the previous model from its own read, which omits write-only lists, so a
 * handler that removes the entries missing from the new list sees none to remove.
 */

type Bag = Readonly<Record<string, unknown>>;

export interface RemovalInput {
  region: string;
  physicalId: string;
  previous: Bag;
  desired: Bag;
  /** The live Cloud Control model. An update that sent no patch returns none. */
  readModel: () => Promise<Bag>;
  /** An error that names the resource and says the update itself was applied. */
  failure: (detail: string) => Error;
  /** `desired` is AWS's own read, which leaves the list out. */
  fromReadback: boolean;
  dropped: (property: string) => string[];
  /** Live entries no list names, reported when a recorded entry is redacted: one may be it. */
  reportUnnamed: (property: string, live: () => Promise<string[]>) => Promise<void>;
  warn: (message: string) => void;
}

const POLL_MS = 2_000;
const POLLS = 150;

/** Whether a recorded value can be `value`, a redacted leaf standing for any value. */
function canBe(recorded: unknown, value: unknown): boolean {
  if (typeof recorded !== 'object' || recorded === null) {
    return isDeepStrictEqual(recorded, value) || isRedactedRecordedValue(recorded);
  }
  if (typeof value !== 'object' || value === null) return false;
  const keys = Object.keys(recorded);
  return (
    Array.isArray(recorded) === Array.isArray(value) &&
    keys.length === Object.keys(value).length &&
    keys.every(
      (key) => Object.hasOwn(value, key) && canBe((recorded as Bag)[key], (value as Bag)[key])
    )
  );
}

/** Each desired entry accounts for one sent entry, exact matches first. */
function lostEntry(sent: unknown[], desired: unknown[]): boolean {
  const left = [...desired];
  const unmatched = (entries: unknown[], matches: (a: unknown, b: unknown) => boolean): unknown[] =>
    entries.filter((entry) => {
      const at = left.findIndex((candidate) => matches(entry, candidate));
      if (at >= 0) left.splice(at, 1);
      return at < 0;
    });
  const present = sent.filter((entry) => entry !== null && entry !== undefined);
  const hidden = unmatched(present, isDeepStrictEqual);
  // The entry that can be the fewest goes first, or a wholly redacted one takes its only match.
  const choices = (entry: unknown): number => left.filter((value) => canBe(entry, value)).length;
  hidden.sort((a, b) => choices(a) - choices(b));
  return unmatched(hidden, canBe).length > 0;
}

const topLevelOf = (path: string): string => path.split('.', 1)[0]!;

export function droppedEntries(previous: unknown, desired: unknown): unknown[] {
  if (!Array.isArray(previous)) return [];
  const kept: unknown[] = Array.isArray(desired) ? desired : [];
  return previous.filter(
    (entry) =>
      entry !== null && entry !== undefined && !kept.some((k) => isDeepStrictEqual(k, entry))
  );
}

async function until(what: string, settled: () => Promise<boolean>): Promise<void> {
  const reads = waitReads(getLogger(), what, 'ends-on-interrupt');
  for (let poll = 0; !(await reads.next(settled)); poll++) {
    if (poll === POLLS) {
      throw markNonRetryable(
        new Error(
          safeMsg`AWS accepted ${what} but did not finish it in time${reads.note()}. Retry the deploy.`
        )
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
  [
    'AWS::Lex::Bot',
    {
      properties: [BOT_ALIAS_TAGS],
      permissions: 'cloudformation:GetResource, tag:UntagResources and lex:UntagResource',
      run: untagTestBotAlias,
    },
  ],
  [
    'AWS::Synthetics::Canary',
    {
      properties: [CANARY_REPLICAS],
      permissions:
        "synthetics:GetCanary, synthetics:UntagResource and, for tags replicated to the replica's function, lambda:UntagResource",
      run: untagCanaryReplicas,
    },
  ],
]);

/** What tells the elements of one list apart, so that their inner lists are not mixed up. */
const identityOf = (element: unknown): string =>
  JSON.stringify(
    Object.entries((element ?? {}) as Bag).filter(
      ([name, value]) => /(?:Id|Name|Key)$/.test(name) && typeof value === 'string'
    )
  );

/**
 * The lists at a dotted path by the object that holds them; `*` steps through a list, `{}`
 * through the values of a map.
 */
export function listsAt(bag: unknown, path: string): Map<string, unknown[]> {
  let nodes: [holder: string, node: unknown][] = [['', bag]];
  for (const segment of path.split('.')) {
    nodes = nodes.flatMap(([holder, node]): [string, unknown][] => {
      if (segment === '*') {
        if (!Array.isArray(node)) return [];
        return node.map((element: unknown) => [`${holder}/${identityOf(element)}`, element]);
      }
      if (node === null || typeof node !== 'object') return [];
      if (segment === '{}') {
        return Object.entries(node).map(([key, value]) => [`${holder}/${key}`, value]);
      }
      return Object.hasOwn(node, segment) ? [[holder, (node as Bag)[segment]]] : [];
    });
  }
  const lists = new Map<string, unknown[]>();
  for (const [holder, node] of nodes) {
    if (Array.isArray(node))
      lists.set(holder, [...(lists.get(holder) ?? []), ...(node as unknown[])]);
  }
  return lists;
}

/**
 * Every entry an update may have sent. After a failed update `previous` is AWS's own read, which
 * never holds the list.
 */
function sentSides(
  path: string,
  previous: Bag,
  context: UpdateContext | undefined
): Map<string, unknown[]>[] {
  const unsettled = context?.unsettledProperties?.has(topLevelOf(path)) === true;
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
  return sides.map((side) => listsAt(side, path));
}

const sentEntries = (...args: Parameters<typeof sentSides>): unknown[] =>
  sentSides(...args).flatMap((side) => [...side.values()].flat());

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
    cloudControl: Pick<CloudControlClient, 'send'>;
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

  const unreviewed = (UNREVIEWED_LIST_SHRINKS.get(resourceType) ?? []).filter((path) => {
    const lists = listsAt(desired, path);
    const nested = path !== topLevelOf(path);
    // A nested list can leave while the object around it stays, which nothing else reports.
    const updated = nested ? desired[topLevelOf(path)] !== undefined : lists.size > 0;
    const unread = context?.desiredFromAwsReadback === true && lists.size === 0;
    if (!updated || unread) return false;
    return sentSides(path, previous, context).some((side) =>
      [...side].some(([holder, sent]) => lostEntry(sent, lists.get(holder) ?? []))
    );
  });
  for (const property of unreviewed) {
    step.warn(
      safeMsg`${logicalId} (${resourceType}): entries were taken out of ${property}, which AWS does not report back. ` +
        'cdkd sent the new value but cannot tell whether AWS dropped the entries, and cdkd drift does not show it. Check the resource in AWS.'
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
      readModel: async () => {
        const { ResourceDescription } = await step.cloudControl.send(
          new GetResourceCommand({ TypeName: resourceType, Identifier: physicalId })
        );
        return JSON.parse(ResourceDescription?.Properties ?? '{}') as Bag;
      },
      failure,
      fromReadback: context?.desiredFromAwsReadback === true,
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
      warn: (message) => step.warn(safeMsg`${logicalId} (${resourceType}): ` + message),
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
