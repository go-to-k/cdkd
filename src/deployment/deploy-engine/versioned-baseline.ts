import type { ResourceState, StackState } from '../../types/state.js';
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
  SecretPositions,
  keysNotTaken,
  withKeysNotKnown,
  withMovedSecretsSent,
} from './earlier-secrets.js';
import { deepEqualJsonValue } from '../secret-redaction/redact-path/json-equality.js';
import type { JournaledBaseline, JournalVerdicts } from './journaled-baseline.js';

type Bag = Record<string, unknown>;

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
  secretMoved: boolean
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
  const hidden = [
    ...keysNotTaken(before, now, observed, secretMoved),
    // It held the secret of a sibling, which may have gone since.
    ...Object.keys(observed).filter((key) => !deepEqualJsonValue(observed[key], stripped[key])),
  ];
  return {
    record: before,
    later: hidden.length > 0 ? [...later, withKeysNotKnown(now.properties, hidden)] : later,
  };
}

/**
 * The baselines only earlier versions of the state still hold: a killed deploy writes no journal,
 * and a success deletes it. For one the journal holds, adds what a killed deploy sent after it.
 * `versions` is newest first and has no gap. Any doubt gives none. `anyRead` says whether AWS
 * answered for one of them: a baseline has no use without that, and a read can fail in every deploy.
 */
export async function versionedBaselines(
  state: Pick<StackState, 'resources' | 'stackInstanceId'>,
  journal: JournalVerdicts,
  versions: () => AsyncIterable<unknown>,
  anyRead: (logicalIds: readonly string[]) => Promise<boolean>,
  onUnreadable: (error: unknown) => void
): Promise<Map<string, JournaledBaseline>> {
  const found = new Map<string, JournaledBaseline>();
  if (!journal.complete) return found;
  const { stackInstanceId } = state;
  const pending = new Map<string, { now: ResourceState; proof: Proof | undefined; later: Bag[] }>();
  try {
    for (const [logicalId, record] of Object.entries(state.resources)) {
      const overtaken = journal.overtaken.has(logicalId);
      if ((journal.settled.has(logicalId) && !overtaken) || !lostItsBaseline(record)) continue;
      if (typeof record.physicalId !== 'string' || !isBag(record.properties)) continue;
      const proof = proofFor(record, stackInstanceId);
      if (proof === undefined && !overtaken) continue;
      const sent = withKeysNotKnown(record.properties, unsettledPropertiesOf(record));
      pending.set(logicalId, {
        // The deploy goes on changing the records it loaded.
        now: { ...record },
        proof,
        later: [sent, ...(journal.later.get(logicalId) ?? [])],
      });
    }
    if (pending.size === 0) return found;
    const secrets = new SecretPositions();
    secrets.note({ resources: state.resources });
    if (!(await anyRead([...pending.keys()]))) return found;
    for await (const body of versions()) {
      if (!isBag(body) || !isBag(body['resources'])) break;
      const secretsThen = secrets.in(body);
      if (body['stackInstanceId'] !== stackInstanceId) break;
      if (secretsThen === 'plain') {
        // What was sent after a journaled baseline is only compared, never stored.
        for (const id of [...pending.keys()]) if (!journal.found.has(id)) pending.delete(id);
      }
      const resources = body['resources'];
      for (const [logicalId, { now, proof, later }] of [...pending]) {
        const raw = Object.hasOwn(resources, logicalId) ? resources[logicalId] : undefined;
        const before = raw as ResourceState;
        if (!isBag(raw) || !isBag(before.properties) || !isSameResource(now, before, proof)) {
          pending.delete(logicalId);
        } else if (lostItsBaseline(before)) {
          later.push(withKeysNotKnown(before.properties, unsettledPropertiesOf(before)));
          // Even if the walk ends early: what is known to be sent counts.
          const journaled = journal.found.get(logicalId);
          if (journaled !== undefined) {
            // `later` names no secret at a key left unsettled.
            later.push(before.properties);
            const { record } = journaled;
            const sent = withMovedSecretsSent(record, now, [...journaled.later, ...later]);
            found.set(logicalId, { record, later: sent });
          }
        } else {
          pending.delete(logicalId);
          if (
            !journal.found.has(logicalId) &&
            isBag(before.observedProperties) &&
            before.observedBaselineRefused !== true
          ) {
            found.set(
              logicalId,
              takenFrom(before, now, logicalId, body, later, secretsThen === 'moved')
            );
          }
        }
      }
      if (pending.size === 0) break;
      secrets.note({ resources });
    }
  } catch (error) {
    onUnreadable(error);
  }
  return found;
}
