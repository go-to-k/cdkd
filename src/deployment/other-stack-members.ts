import { withoutSiblingBusStatements } from '../provisioning/event-bus-statements.js';
import { withoutRedactedSiblingMembers } from '../provisioning/sibling-owned-members/redacted-siblings.js';
import {
  type UnexplainedKey,
  unexplainedKeys,
  withoutUnexplainedMembers,
} from '../provisioning/sibling-owned-members/unexplained-members.js';
import type { S3StateBackend } from '../state/s3-state-backend.js';
import type { Logger } from '../types/config.js';
import type { ReadCurrentStateContext } from '../types/resource.js';
import type { ResourceState, StackState } from '../types/state.js';
import { describeAwsFailure } from '../utils/aws-failure-text.js';
import { asIsMessage, safeMsg } from '../utils/display-safe.js';
import {
  type CrossStackWriterLoader,
  type CrossStackWriters,
  NO_CROSS_STACK_WRITERS,
  createCrossStackWriterLoader,
  unreadableStacksFor,
  unreadableStacksRemedy,
} from './cross-stack-writers.js';
import { goneRecords } from './sibling-redacted-baselines.js';
import { buildReadCurrentStateContext } from './read-current-state-context.js';
import { carryRedactionMarks } from './secret-redaction/pairs.js';

type Bag = Record<string, unknown>;

interface OtherStackMembersDeps {
  stateBackend: Pick<S3StateBackend, 'getState' | 'listStacks'>;
  logger: Pick<Logger, 'warn'>;
  stackName: string;
  region: string;
  /** What holds this stack's dropped records during a rollback; a deploy passes its state. */
  dropped?: ReadonlyArray<DroppedRecords>;
}

export type DroppedRecords = Partial<Pick<StackState, 'orphans' | 'supersededResources'>>;

function droppedAmong(hosts: readonly DroppedRecords[]): Required<DroppedRecords> {
  const all = <T>(list: (host: DroppedRecords) => readonly T[] | undefined): T[] =>
    hosts.flatMap((host) => {
      const rows = list(host);
      return Array.isArray(rows) ? (rows as T[]) : [];
    });
  return {
    orphans: all((host) => host.orphans),
    supersededResources: all((host) => host.supersededResources),
  };
}

interface Reading {
  logicalId: string;
  record: Pick<ResourceState, 'resourceType' | 'physicalId' | 'properties'>;
  readback: Bag;
  /** The baseline this one replaces: its members are not looked up again. */
  previous: Bag | undefined;
  siblings: () => ReadCurrentStateContext['siblings'];
  mask: (text: string) => string;
}

type Siblings = NonNullable<ReadCurrentStateContext['siblings']>;

const openKeys = (
  { resourceType, physicalId, properties }: Reading['record'],
  bag: Bag,
  siblings: Siblings,
  previous: Bag | undefined,
  certain = false
): UnexplainedKey[] =>
  unexplainedKeys(resourceType, physicalId, bag, properties, siblings, { previous, certain });

const withoutSiblings = (
  { resourceType, physicalId, properties }: Reading['record'],
  bag: Bag,
  siblings: Siblings,
  previous: Bag | undefined
): Bag =>
  withoutRedactedSiblingMembers(resourceType, physicalId, bag, properties, siblings, {
    previous,
    context: { afterOwnWrite: true },
  });

const withMarksOf = (readback: Bag, kept: Bag): Bag =>
  kept === readback ? readback : carryRedactionMarks(readback, kept);

/** The readback may predate the delete, so it can still hold what these wrote. */
const beforeCopies = (siblings: Siblings): Siblings =>
  Object.fromEntries(Object.entries(siblings).map(([id, s]) => [`${id} (before)`, s]));

/** `kept`: without what may be an own redacted record's. `left`: the keys then unexplained. */
function explainedByOwn(reading: Omit<Reading, 'logicalId' | 'mask'>): {
  kept: Bag;
  left: string[];
} {
  const { record, readback, previous } = reading;
  if (openKeys(record, readback, {}, previous).length === 0) return { kept: readback, left: [] };
  const own = reading.siblings() ?? {};
  const kept = withoutSiblings(record, readback, own, previous);
  // Now only a certain match explains the rest.
  return {
    kept,
    left: openKeys(record, kept, own, previous, true).map(({ path }) => path[0]!),
  };
}

/**
 * Keeps a member that may be another stack's secret out of a baseline a deploy or a rollback
 * stores. No stack is listed or read before a readback holds a new member nothing here explains.
 */
export class OtherStackMembers {
  private loader: Promise<CrossStackWriterLoader> | undefined;

  private readonly deps: OtherStackMembersDeps;

  constructor(deps: OtherStackMembersDeps) {
    this.deps = deps;
  }

  /** This stack's records no longer managed, whose AWS side may still write into a parent. */
  droppedRecords(): DroppedRecords {
    return droppedAmong(this.deps.dropped ?? []);
  }

  async withoutOthersSecrets(reading: Reading): Promise<Bag> {
    const { logicalId, record, readback, previous, mask } = reading;
    const own = explainedByOwn(reading);
    // The save gate knows a sibling's rule only by its recorded port, so the stripped bag is stored.
    if (own.left.length === 0) return withMarksOf(readback, own.kept);
    const { others, unread } = await this.load(logicalId, record);
    const siblings = { ...others.siblings, ...reading.siblings() };
    let kept = withoutSiblingBusStatements(
      record,
      withoutSiblings(record, readback, siblings, previous),
      { siblings }
    );
    const left = unread === '' ? [] : openKeys(record, kept, siblings, previous, true);
    if (left.length > 0) {
      kept = withoutUnexplainedMembers(kept, left, previous);
      this.deps.logger.warn(
        safeMsg`${mask(logicalId)} (${record.resourceType}): AWS holds a new ${left.map(({ key }) => key).join(', ')} member this stack does not record, and the state of other stacks could not be read (${asIsMessage(mask(unread))}), so the member was left out of the drift baseline: it may be a secret of another stack. ${unreadableStacksRemedy(this.deps.stackName)}`
      );
    }
    return withMarksOf(readback, kept);
  }

  /**
   * `baseline` is what will be stored: it may already lack a member the readback held. A resource
   * this run created holds nothing of another stack yet.
   */
  async withoutOthersSecretsAtDrain(
    logicalId: string,
    baseline: Bag,
    resources: Record<string, ResourceState>,
    previous: Readonly<Record<string, ResourceState>>,
    masker: () => (text: string) => string,
    dropped: { before?: DroppedRecords; now?: DroppedRecords } = {}
  ): Promise<Bag> {
    const record = resources[logicalId]!;
    const before = previous[logicalId];
    if (before?.physicalId !== record.physicalId) return baseline;
    return this.withoutOthersSecrets({
      logicalId,
      record,
      readback: baseline,
      previous: before.observedProperties,
      siblings: () => {
        const current = buildReadCurrentStateContext({ ...dropped.now, resources }, logicalId);
        const gone = goneRecords(previous, resources);
        const past = buildReadCurrentStateContext(
          { ...dropped.before, resources: gone },
          logicalId
        );
        return { ...beforeCopies(past.siblings ?? {}), ...current.siblings };
      },
      mask: (text) => masker()(text),
    });
  }

  /** Undefined when the stack has no record. */
  async stateOf(stackName: string): Promise<StackState | undefined> {
    return (await this.deps.stateBackend.getState(stackName, this.deps.region))?.state;
  }

  private async load(
    logicalId: string,
    record: Reading['record']
  ): Promise<{ others: CrossStackWriters; unread: string }> {
    const { stateBackend, stackName, region } = this.deps;
    try {
      this.loader ??= stateBackend
        .listStacks()
        .then((refs) => createCrossStackWriterLoader(stateBackend, refs));
      const load = await this.loader;
      const others = await load(stackName, region, {
        resources: { [logicalId]: record as ResourceState },
      });
      return { others, unread: unreadableStacksFor(others, record.resourceType).join(', ') };
    } catch (err) {
      return { others: NO_CROSS_STACK_WRITERS, unread: describeAwsFailure(err).summary };
    }
  }
}
