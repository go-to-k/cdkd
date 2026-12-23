import type { ResourceState, StackState } from '../../types/state.js';
import { unsettledPropertiesOf } from '../../state/unsettled-properties.js';
import { withoutRedactedSiblingMembers } from '../../provisioning/sibling-owned-members/redacted-siblings.js';
import { childStoredInParentTypes } from '../child-of-recreated-parent.js';
import { secretBearingKey } from '../expected-baseline.js';
import { captureMissedOf } from '../observed-capture-missed.js';
import { buildReadCurrentStateContext } from '../read-current-state-context.js';
import {
  DELETE_IDENTITY_ATTRIBUTES,
  identityText,
  isSameIdentityValue,
  isUsableIdentityValue,
  physicalIdIsIdentity,
} from '../recorded-identity-attributes.js';
import { deepEqualJsonValue } from '../secret-redaction/redact-path/json-equality.js';
import { mentionsDynamicReference, mentionsMask } from '../secret-redaction/recorded-secrecy.js';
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

/** Equal to no value of a template or of AWS, so the key counts as sent. */
const NOT_KNOWN = { 'cdkd:not-known': true };

const withKeysNotKnown = (bag: Bag, keys: Iterable<string>): Bag => ({
  ...bag,
  ...Object.fromEntries([...keys].map((key) => [key, NOT_KNOWN])),
});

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

const isSecretText = (value: string): boolean =>
  mentionsMask(value) || mentionsDynamicReference(value);

/** Where the newer bodies hold a mask or a secret reference. */
class SecretPositions {
  private readonly at = new Map<string, readonly (string | number)[]>();

  note(body: unknown): void {
    const walk = (node: unknown, path: readonly (string | number)[]): void => {
      if (typeof node === 'string') {
        if (isSecretText(node)) this.at.set(JSON.stringify(path), path);
      } else if (Array.isArray(node)) node.forEach((item, i) => walk(item, [...path, i]));
      else if (isBag(node)) for (const [k, v] of Object.entries(node)) walk(v, [...path, k]);
    };
    walk(body, []);
  }

  /**
   * What an older body holds there. `plain`: the plaintext, so a readback can echo it anywhere.
   * `moved`: nothing at one of them, so it can be the plaintext of another place.
   */
  in(body: unknown): 'secret' | 'moved' | 'plain' {
    let found: 'secret' | 'moved' = 'secret';
    for (const path of this.at.values()) {
      let node = body;
      for (const segment of path) {
        node =
          typeof node === 'object' && node !== null && Object.hasOwn(node, segment)
            ? (node as Record<string | number, unknown>)[segment]
            : undefined;
      }
      if (node === undefined || node === null) found = 'moved';
      else if (typeof node !== 'string' || !isSecretText(node)) return 'plain';
    }
    return found;
  }
}

function scalarsOf(value: unknown, out = new Set<string>()): Set<string> {
  if (typeof value === 'string' || typeof value === 'number') out.add(String(value));
  else if (typeof value === 'object' && value !== null) {
    for (const member of Object.values(value)) scalarsOf(member, out);
  }
  return out;
}

/** The snapshot's keys that may hold a secret, if there can be one: AWS can echo it anywhere. */
function keysNotTaken(
  before: ResourceState,
  now: ResourceState,
  observed: Bag,
  secretMoved: boolean
): string[] {
  const bears = (key: string): boolean =>
    secretBearingKey(before, observed, key) || secretBearingKey(now, observed, key);
  const keys = Object.keys(observed);
  if (
    !secretMoved &&
    ![...keys, ...Object.keys(before.properties), ...Object.keys(now.properties)].some(bears)
  ) {
    return [];
  }
  // Not one declared then only: it can have become a secret since.
  const declared = scalarsOf(
    Object.entries(before.properties)
      .filter(([key, value]) => !bears(key) && deepEqualJsonValue(value, now.properties[key]))
      .map(([, value]) => value)
  );
  return keys.filter(
    (key) => bears(key) || [...scalarsOf(observed[key])].some((text) => !declared.has(text))
  );
}

function takenFrom(
  before: ResourceState,
  now: ResourceState,
  logicalId: string,
  body: Bag,
  later: readonly Bag[],
  secretMoved: boolean
): JournaledBaseline {
  const context = buildReadCurrentStateContext(body as unknown as StackState, logicalId);
  const observed = withoutRedactedSiblingMembers(
    before.resourceType,
    before.physicalId,
    before.observedProperties!,
    before.properties,
    context.siblings,
    { previous: before.observedProperties, context: { ...context, afterOwnWrite: true } }
  );
  const hidden = keysNotTaken(before, now, observed, secretMoved);
  return {
    record: { ...before, observedProperties: observed },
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
      if (body['stackInstanceId'] !== stackInstanceId || secretsThen === 'plain') break;
      const resources = body['resources'];
      for (const [logicalId, { now, proof, later }] of [...pending]) {
        const raw = Object.hasOwn(resources, logicalId) ? resources[logicalId] : undefined;
        const before = raw as ResourceState;
        if (!isBag(raw) || !isBag(before.properties) || !isSameResource(now, before, proof)) {
          pending.delete(logicalId);
        } else if (lostItsBaseline(before)) {
          later.push(withKeysNotKnown(before.properties, unsettledPropertiesOf(before)));
        } else {
          pending.delete(logicalId);
          const journaled = journal.found.get(logicalId);
          if (journaled !== undefined) {
            found.set(logicalId, { ...journaled, later: [...journaled.later, ...later] });
          } else if (isBag(before.observedProperties) && before.observedBaselineRefused !== true) {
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
