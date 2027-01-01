import type { ResourceState, StackState } from '../../types/state.js';
import { FsxRouteHistory, routeIds } from '../../provisioning/fsx-route-tables.js';
import { unsettledPropertiesOf } from '../../state/unsettled-properties.js';
import { withoutRedactedSiblingMembers } from '../../provisioning/sibling-owned-members/redacted-siblings.js';
import { childStoredInParentTypes } from '../child-of-recreated-parent.js';
import { captureMissedOf } from '../observed-capture-missed.js';
import { buildReadCurrentStateContext } from '../read-current-state-context.js';
import {
  DELETE_IDENTITY_ATTRIBUTES,
  identityText,
  isSameIdentityValue,
  isUsableIdentityValue,
  physicalIdIsIdentity,
} from '../recorded-identity-attributes.js';
import {
  holdsSecret,
  keysNotInTheOpen,
  mayRepeatFromJournal,
  mayRepeatFromVersion,
  withKeysNotKnown,
} from './earlier-secrets.js';
import { deepEqualJsonValue } from '../secret-redaction/redact-path/json-equality.js';
import type { JournaledBaseline, JournalVerdicts } from './journaled-baseline.js';

type Bag = Record<string, unknown>;

export class BaselineHistory {
  journal: JournalVerdicts | undefined;
  versioned: Promise<ReadonlyMap<string, JournaledBaseline>> = Promise.resolve(new Map());
  private versionCandidates: readonly string[] | undefined;
  noteDrained: (read: ReadonlySet<string>) => void = () => undefined;

  /** The drain never waits for a refresh replaced by a deploy's own read. */
  anyRead(refreshes: ReadonlyMap<string, Promise<unknown>>) {
    const drained = new Promise<ReadonlySet<string>>((resolve) => (this.noteDrained = resolve));
    return (ids: readonly string[]) =>
      new Promise<boolean>((resolve) => {
        this.versionCandidates = ids;
        const ifRead = (read: unknown): void => {
          if (read !== undefined) resolve(true);
        };
        for (const id of ids) refreshes.get(id)?.then(ifRead, () => undefined);
        void drained.then((read) => resolve(ids.some((id) => read.has(id))));
      });
  }

  /** An interrupted omission can leave the declaration in history alone.
   * Wait for the existing version walk only when this refresh unblocks it. */
  async retainedFsxRoutes(
    logicalId: string,
    current: ResourceState,
    desired: Record<string, unknown>,
    refreshTasks: ReadonlyMap<string, Promise<unknown>>
  ) {
    const key = ['OntapConfiguration', 'OpenZFSConfiguration'].find(
      (name) =>
        routeIds(desired[name]) && !Object.hasOwn(current.properties?.[name] ?? {}, 'RouteTableIds')
    );
    if (
      !key ||
      current.provisionedBy !== 'sdk' ||
      current.observedProperties ||
      current.awsReadRecordedKeys ||
      current.observedBaselineRefused
    )
      return undefined;
    const history = this.journal?.fsxRoutes?.get(logicalId);
    const journal = this.journal?.found.get(logicalId)?.record;
    if (!history && !journal) return undefined;
    const versioned =
      this.versionCandidates?.includes(logicalId) &&
      (await refreshTasks.get(logicalId)) !== undefined
        ? (await this.versioned).get(logicalId)?.record
        : undefined;
    const earlier = versioned ?? journal;
    const ids =
      history?.previous(current, earlier)?.retained ??
      routeIds(earlier?.properties?.[key]) ??
      routeIds(earlier?.observedProperties?.[key]);
    return ids && { [key]: { RouteTableIds: ids } };
  }
}

const isBag = (value: unknown): value is Bag =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Its provider can delete and create it again under one id, without a new name generation. */
export const REPLACED_BY_PROVIDER_TYPES: ReadonlySet<string> = new Set([
  'AWS::EC2::Route',
  'AWS::EC2::SecurityGroupIngress',
  'AWS::Route53::RecordSet',
]);

const identityOf = (record: ResourceState): string | undefined => {
  const key = Object.hasOwn(DELETE_IDENTITY_ATTRIBUTES, record.resourceType)
    ? DELETE_IDENTITY_ATTRIBUTES[record.resourceType]!
    : undefined;
  const attributes: unknown = record.attributes;
  return key !== undefined && isBag(attributes) && Object.hasOwn(attributes, key)
    ? identityText(attributes[key])
    : undefined;
};

type Proof = 'id' | 'identity' | 'generation';

/** What shows that two records with one id name one AWS resource, not one created again. */
function proofFor(record: ResourceState, stackInstanceId: unknown): Proof | undefined {
  const { resourceType, physicalId, provisionedBy } = record;
  if (physicalIdIsIdentity(resourceType, physicalId, provisionedBy ?? 'sdk')) return 'id';
  if (identityOf(record) !== undefined) return 'identity';
  // Every replacement by the engine takes the next generation, whether or not it names the resource.
  return typeof stackInstanceId === 'string' &&
    stackInstanceId !== '' &&
    !REPLACED_BY_PROVIDER_TYPES.has(resourceType) &&
    !childStoredInParentTypes().includes(resourceType)
    ? 'generation'
    : undefined;
}

function isSameResource(now: ResourceState, before: ResourceState, proof?: Proof): boolean {
  if (
    before.physicalId !== now.physicalId ||
    before.resourceType !== now.resourceType ||
    (before.provisionedBy ?? 'sdk') !== (now.provisionedBy ?? 'sdk')
  ) {
    return false;
  }
  const [a, b] = [identityOf(before), identityOf(now)];
  if (a !== undefined || b !== undefined) {
    return isUsableIdentityValue(a) && isUsableIdentityValue(b) && isSameIdentityValue(a, b);
  }
  return (
    proof === 'id' ||
    (before.nameGeneration === now.nameGeneration &&
      before.nameGenerationHigh === now.nameGenerationHigh)
  );
}

/** Whether cdkd's own write left the record without a baseline. An import that did names its keys. */
const lostItsBaseline = (record: ResourceState): boolean =>
  captureMissedOf(record) &&
  record.observedBaselineRefused !== true &&
  record.awsReadRecordedKeys === undefined;

function takenFrom(
  before: ResourceState,
  now: ResourceState,
  logicalId: string,
  body: Bag,
  later: readonly Bag[],
  secretSeen: boolean
): JournaledBaseline {
  const context = buildReadCurrentStateContext(body as unknown as StackState, logicalId);
  const observed = before.observedProperties!;
  const stripped = withoutRedactedSiblingMembers(
    before.resourceType,
    before.physicalId,
    observed,
    before.properties,
    context.siblings,
    { previous: observed, context: { ...context, afterOwnWrite: true } }
  );
  // It held the secret of a sibling, which may have gone since.
  const ofSibling = Object.keys(observed).filter(
    (key) => !deepEqualJsonValue(observed[key], stripped[key])
  );
  return {
    record: before,
    later,
    mayRepeat: [...mayRepeatFromVersion(before, now, secretSeen), ...ofSibling],
    mayRepeatIfSecret: [...keysNotInTheOpen(before, now), ...ofSibling],
  };
}

/**
 * The baselines only earlier versions of the state still hold: a killed deploy writes no journal,
 * and a success deletes it. For one the journal holds, adds what a killed deploy sent after it.
 * `versions` is newest first and has no gap. Any doubt gives none. `anyRead` says whether AWS
 * answered for one of them: a baseline has no use without that, and a read can fail in every deploy.
 */
export async function versionedBaselines(
  state: Pick<StackState, 'resources' | 'stackInstanceId'> &
    Partial<Pick<StackState, 'lastModified'>>,
  journal: JournalVerdicts,
  /** Whatever else can show that the stack has a secret: the journal and the template. */
  alsoRead: unknown,
  versions: () => AsyncIterable<unknown>,
  anyRead: (logicalIds: readonly string[]) => Promise<boolean>,
  onUnreadable: (error: unknown) => void
): Promise<Map<string, JournaledBaseline>> {
  const found = new Map<string, JournaledBaseline>();
  if (!journal.complete) return found;
  const { stackInstanceId } = state;
  const pending = new Map<string, { now: ResourceState; proof: Proof | undefined; later: Bag[] }>();
  let secretSeen = false;
  /** Of a journaled baseline: `later` once the walk found more. */
  const overtook = new Map<string, { now: ResourceState; later: Bag[] }>();
  try {
    for (const [logicalId, record] of Object.entries(state.resources)) {
      const overtaken = journal.overtaken.has(logicalId);
      if ((journal.settled.has(logicalId) && !overtaken) || !lostItsBaseline(record)) continue;
      if (typeof record.physicalId !== 'string' || !isBag(record.properties)) continue;
      const proof = proofFor(record, stackInstanceId);
      if (proof === undefined && !overtaken) continue;
      const sent = withKeysNotKnown(record.properties, unsettledPropertiesOf(record));
      if (record.resourceType === 'AWS::FSx::FileSystem' && record.provisionedBy === 'sdk') {
        const routes = (journal.fsxRoutes ??= new Map());
        if (!routes.has(logicalId)) routes.set(logicalId, new FsxRouteHistory(record.physicalId));
      }
      pending.set(logicalId, {
        // The deploy goes on changing the records it loaded.
        now: { ...record },
        proof,
        later: [sent, ...(journal.later.get(logicalId) ?? [])],
      });
    }
    if (pending.size === 0) return found;
    secretSeen = holdsSecret(state) || holdsSecret(alsoRead);
    if (!(await anyRead([...pending.keys()]))) return found;
    for await (const body of versions()) {
      if (!isBag(body) || !isBag(body['resources'])) break;
      if (body['stackInstanceId'] !== stackInstanceId) break;
      const resources = body['resources'];
      secretSeen ||= holdsSecret(body);
      for (const [logicalId, { now, proof, later }] of [...pending]) {
        const raw = Object.hasOwn(resources, logicalId) ? resources[logicalId] : undefined;
        const before = raw as ResourceState;
        if (!isBag(raw) || !isBag(before.properties) || !isSameResource(now, before, proof)) {
          pending.delete(logicalId);
        } else if (lostItsBaseline(before)) {
          const props = withKeysNotKnown(before.properties, unsettledPropertiesOf(before));
          later.push(props);
          journal.fsxRoutes
            ?.get(logicalId)
            ?.note(
              before.properties,
              typeof body['lastModified'] === 'number' ? body['lastModified'] : 0,
              'snapshot'
            );
          if (journal.found.has(logicalId)) {
            overtook.set(logicalId, { now, later });
          }
        } else {
          pending.delete(logicalId);
          if (
            !journal.found.has(logicalId) &&
            isBag(before.observedProperties) &&
            before.observedBaselineRefused !== true
          ) {
            const baseline = takenFrom(before, now, logicalId, body, later, secretSeen);
            found.set(logicalId, baseline);
          }
        }
      }
      if (pending.size === 0) break;
    }
  } catch (error) {
    onUnreadable(error);
  }
  // Even if the walk ended early: what is known to be sent counts.
  for (const [logicalId, { now, later }] of overtook) {
    const { record, later: journaled } = journal.found.get(logicalId)!;
    const all = [...journaled, ...later];
    const mayRepeat = mayRepeatFromJournal(record, now, all);
    const baseline: JournaledBaseline = { record, later: all, mayRepeat };
    found.set(logicalId, baseline);
  }
  return found;
}
