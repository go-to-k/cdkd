import { SDK_PHYSICAL_ID_CLASSES } from '../../../deployment/physical-id-classes.js';
import { recordedSecrecyOf } from '../../../deployment/secret-redaction/recorded-secrecy.js';
import { defineOwnKey } from '../../../utils/own-keys.js';
import { isSecretValuedAttribute } from '../../../utils/stringify.js';
import { getAttTarget } from './sibling-refs.js';
import type { ImportRow } from './types.js';

/** The other id classes are ids cdkd builds itself. */
const AWS_ID_TYPES: ReadonlySet<string> = new Set(
  SDK_PHYSICAL_ID_CLASSES.filter(([, idClass]) => idClass === 'minted' || idClass === 'name').map(
    ([type]) => type
  )
);

/** Cloud Control was asked by the primary identifier. An SDK provider may record another id. */
function recordsPrimaryIdentifier(row: ImportRow): boolean {
  return row.provisionedBy === 'cc-api' || AWS_ID_TYPES.has(row.resourceType);
}

/**
 * AWS accepts other spellings of an id the user types (a KMS alias, an ARN with a part left out).
 * These forms have one spelling each.
 */
const ONE_SPELLING =
  /^(?:[a-z]+-(?:[0-9a-f]{8}|[0-9a-f]{17}|[0-9a-f]{32})|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|j-[A-Z0-9]+|Z[A-Z0-9]+|https:\/\/sqs\.[a-z0-9.-]+\/\d{12}\/[\w.-]+|arn:[a-z-]+:(?:acm|elasticloadbalancing|sns):[a-z0-9-]+:\d{12}:[\w./-]+)$/;

function attributeOf(
  row: ImportRow,
  attribute: string,
  identifiers: ReadonlyMap<string, readonly string[]>,
  readOnly: ReadonlyMap<string, ReadonlyArray<readonly string[]>>
): string | undefined {
  const { resourceType, physicalId, attributes = {} } = row;
  if (
    row.outcome !== 'imported' ||
    physicalId === undefined ||
    row.physicalIdShown !== undefined ||
    row.idFromSecret === true ||
    isSecretValuedAttribute(resourceType, attribute)
  ) {
    return undefined;
  }
  const read = Object.hasOwn(attributes, attribute) ? attributes[attribute] : undefined;
  const identifier = identifiers.get(resourceType);
  const isIdentifier = identifier?.length === 1 && identifier[0] === `/properties/${attribute}`;
  // An SDK provider can return the typed id as the attribute without reading it.
  const fromAws = row.provisionedBy === 'cc-api' || row.attributesFromAws === true;
  const typed =
    row.idFromUser === true && !(fromAws && read !== undefined) && !ONE_SPELLING.test(physicalId);
  if (typed && (read === undefined || read === physicalId)) return undefined;
  if (read !== undefined) {
    // A writable property can echo a value the template keeps secret.
    const readOnlyAttribute = readOnly
      .get(resourceType)
      ?.some((path) => path.length === 1 && path[0] === attribute);
    return (readOnlyAttribute || (isIdentifier && read === physicalId)) &&
      typeof read === 'string' &&
      read !== '' &&
      recordedSecrecyOf({ attributes }, { field: 'attributes', key: attribute }) === 'clear'
      ? read
      : undefined;
  }
  // cdkd records the id of some types that have an ARN as their primary identifier.
  const sameForm = /arn$/i.test(attribute) === physicalId.startsWith('arn:');
  return isIdentifier && sameForm && recordsPrimaryIdentifier(row) ? physicalId : undefined;
}

/**
 * Replaces a `Fn::GetAtt` of a resource this run imported where the value is certain, as its `Ref`
 * already is; anything else stays as written. Makes no AWS call.
 */
export async function substituteParentAttributes(
  value: unknown,
  parents: ReadonlyMap<string, ImportRow>
): Promise<unknown> {
  if (parents.size === 0) return value;
  const { PRIMARY_IDENTIFIER_SNAPSHOT } =
    await import('../../../provisioning/primary-identifier-snapshot.generated.js');
  const { READ_ONLY_PATHS_SNAPSHOT } =
    await import('../../../provisioning/read-only-snapshot.generated.js');
  const walk = (node: unknown): unknown => {
    if (node === null || typeof node !== 'object') return node;
    if (Array.isArray(node)) return node.map(walk);
    const target = getAttTarget(node);
    if (target !== undefined) {
      const row = parents.get(target.logicalId);
      return (
        (row &&
          attributeOf(
            row,
            target.attribute,
            PRIMARY_IDENTIFIER_SNAPSHOT,
            READ_ONLY_PATHS_SNAPSHOT
          )) ??
        node
      );
    }
    const result: Record<string, unknown> = {};
    for (const [key, v] of Object.entries(node)) defineOwnKey(result, key, walk(v));
    return result;
  };
  return walk(value);
}
