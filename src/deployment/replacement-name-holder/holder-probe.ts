import {
  explicitNamePropertyFor,
  fallbackNamePathFor,
  generatedNameFor,
} from '../../provisioning/resource-name.js';
import type { ProvisionedBy } from '../../provisioning/provider-registry.js';
import { displayIdent } from '../../utils/display-safe.js';
import {
  NOT_NAME_KEYED_TYPES,
  type NameKey,
  ownEntry,
  REVERSE_REPLACEMENT_NAME_KEYS,
  flat,
} from './name-keys.js';
import {
  type ReplacementNameChange,
  nameValue,
  physicalIdNames,
  replacementOrderIsCaseSensitive,
} from './deploy-name.js';

/**
 * RDS, DocumentDB and Neptune share one identifier space per account and region. Other pairs are
 * unknown.
 */
export const SHARED_NAME_SPACES: ReadonlyArray<ReadonlySet<string>> = [
  new Set(['AWS::DynamoDB::Table', 'AWS::DynamoDB::GlobalTable']),
  new Set(['AWS::RDS::DBCluster', 'AWS::DocDB::DBCluster', 'AWS::Neptune::DBCluster']),
  new Set(['AWS::RDS::DBInstance', 'AWS::DocDB::DBInstance', 'AWS::Neptune::DBInstance']),
  new Set(['AWS::RDS::DBSubnetGroup', 'AWS::DocDB::DBSubnetGroup', 'AWS::Neptune::DBSubnetGroup']),
];

export const RECORD_SET = 'AWS::Route53::RecordSet';

export function reverseReplacementNameKeyKind(
  resourceType: string
): 'keyed' | 'record-set' | 'not-name-keyed' | 'unknown' {
  if (resourceType === RECORD_SET) return 'record-set';
  if (NOT_NAME_KEYED_TYPES.has(resourceType)) return 'not-name-keyed';
  if (nameKeyFor(resourceType) !== undefined) return 'keyed';
  return 'unknown';
}

export function nameKeyFor(resourceType: string): NameKey | undefined {
  if (NOT_NAME_KEYED_TYPES.has(resourceType)) return undefined;
  const own = ownEntry(REVERSE_REPLACEMENT_NAME_KEYS, resourceType);
  if (own !== undefined) return own;
  const property = explicitNamePropertyFor(resourceType);
  // The table is plain-indexed, so an inherited member can come back: accept strings only.
  return typeof property === 'string' ? flat(property) : undefined;
}

export function replacementNameKeyMoves(input: {
  resourceType: string;
  desiredProperties: Record<string, unknown> | undefined;
  recorded: Record<string, unknown> | undefined;
  observed: Record<string, unknown> | undefined;
  physicalId: string;
  oldVia?: ProvisionedBy | undefined;
}): ReplacementNameChange | undefined {
  const key = nameKeyFor(input.resourceType);
  if (key === undefined) return undefined;
  const fold = replacementOrderIsCaseSensitive(input.resourceType)
    ? (v: string): string => v
    : (v: string): string => v.toLowerCase();
  for (const path of key.name) {
    const desiredName = valueAt(input.desiredProperties, path);
    if (desiredName === undefined) continue;
    const held = heldAt(input.recorded, input.observed, path);
    if (held.unreadable || held.value === undefined) return undefined;
    const desired = fold(desiredName);
    if (fold(held.value) === desired) return undefined;
    const byId = nestedNameIdNames(
      input.resourceType,
      input.physicalId,
      desired,
      input.recorded,
      input.oldVia,
      fold
    );
    if (
      input.physicalId === '' ||
      (byId === undefined ? physicalIdNames(fold(input.physicalId), desired) : byId === true)
    ) {
      return undefined;
    }
    const property = path.join('.');
    return {
      property,
      desiredName,
      heldName: held.value,
      heldProperty: property,
      physicalId: input.physicalId,
    };
  }
  return undefined;
}

export function renameMakesRecreateCreateFirst(input: {
  resourceType: string;
  oldResourceType: string;
  recorded: Record<string, unknown> | undefined;
  observed: Record<string, unknown> | undefined;
}): boolean {
  if (input.resourceType !== input.oldResourceType) return false;
  const key = nameKeyFor(input.resourceType);
  if (key === undefined) return false;
  for (const path of key.name) {
    const held = heldAt(input.recorded, input.observed, path);
    if (held.unreadable) return false;
    if (held.value !== undefined) return true;
  }
  return false;
}

export function valueAt(
  bag: Record<string, unknown> | undefined,
  path: readonly string[]
): string | undefined {
  let node: unknown = bag;
  for (const segment of path.slice(0, -1)) {
    if (node === null || typeof node !== 'object' || Array.isArray(node)) return undefined;
    node = Object.prototype.hasOwnProperty.call(node, segment)
      ? (node as Record<string, unknown>)[segment]
      : undefined;
  }
  if (node === null || typeof node !== 'object' || Array.isArray(node)) return undefined;
  const last = path[path.length - 1]!;
  if (!Object.prototype.hasOwnProperty.call(node, last)) return undefined;
  return nameValue(node as Record<string, unknown>, last);
}

export function unreadableAt(
  bag: Record<string, unknown> | undefined,
  path: readonly string[]
): boolean {
  let node: unknown = bag;
  for (const segment of path) {
    if (node === null || typeof node !== 'object' || Array.isArray(node)) return false;
    node = (node as Record<string, unknown>)[segment];
  }
  return node !== undefined && node !== null && valueAt(bag, path) === undefined;
}

export function heldAt(
  recorded: Record<string, unknown> | undefined,
  observed: Record<string, unknown> | undefined,
  path: readonly string[]
): { value: string | undefined; unreadable: boolean } {
  if (unreadableAt(recorded, path)) return { value: undefined, unreadable: true };
  const value = valueAt(recorded, path) ?? valueAt(observed, path);
  return { value, unreadable: value === undefined && unreadableAt(observed, path) };
}

export const isArn = (value: string): boolean => value.startsWith('arn:');

export function holderIdNames(physicalId: string, name: string): boolean {
  if (physicalIdNames(physicalId, name)) return true;
  const elbv2 =
    /^arn:[^:]+:elasticloadbalancing:[^:]*:[^:]*:(?:targetgroup|loadbalancer\/(?:app|net|gwy))\/([^/]+)\/[^/]+$/.exec(
      physicalId
    );
  return elbv2 !== null && elbv2[1] === name;
}

/**
 * The physical id a resource named inside a block gets from the route that made it (no route: an old
 * SDK record). `undefined`: the id does not carry the name, or `scope` does not say the rest of it.
 */
function nestedNameId(
  resourceType: string,
  name: string,
  scope: Record<string, unknown> | undefined,
  via: ProvisionedBy | undefined
): string | undefined {
  const cc = via === 'cc-api';
  const under = (...keys: string[]): string | undefined => {
    const parts = keys.map((key) => valueAt(scope, [key]));
    return parts.includes(undefined) ? undefined : [...parts, name].join('|');
  };
  switch (resourceType) {
    case 'AWS::Glue::Table':
      return cc ? under('CatalogId', 'DatabaseName') : under('DatabaseName');
    case 'AWS::Glue::Connection':
      return cc ? under('CatalogId') : name;
    case 'AWS::Budgets::Budget':
      return cc ? undefined : name;
    default:
      return name;
  }
}

/**
 * Compares the whole id: a name in a block may hold `|`, so an id ending in `|<name>` can be another
 * resource's. `undefined`: not such a type; `'unknown'`: the id cannot answer.
 */
export function nestedNameIdNames(
  resourceType: string,
  physicalId: string,
  name: string,
  scope: Record<string, unknown> | undefined,
  via: ProvisionedBy | undefined,
  fold: (value: string) => string
): boolean | 'unknown' | undefined {
  if ((fallbackNamePathFor(resourceType)?.length ?? 0) <= 1) return undefined;
  const id = nestedNameId(resourceType, name, scope, via);
  return id === undefined ? 'unknown' : fold(id) === fold(physicalId);
}

export const dnsFold = (value: string): string => value.toLowerCase().replace(/\.$/, '');

export const zoneIdFold = (value: string): string => value.replace(/^\/hostedzone\//i, '');

export type ReverseReplacementHolderVerdict =
  | { readonly holds: true }
  | { readonly holds: false; readonly known: boolean; readonly diagnosis: string };

export const HOLDS: ReverseReplacementHolderVerdict = { holds: true };

export function elsewhere(diagnosis: string): ReverseReplacementHolderVerdict {
  return { holds: false, known: true, diagnosis };
}

export function unproven(diagnosis: string): ReverseReplacementHolderVerdict {
  return { holds: false, known: false, diagnosis };
}

/** Mask before displayIdent: its escaping and cutting would stop the masker matching the plaintext. */
export interface Renderer {
  shown(value: string): string;
  quoted(value: string): string;
}

export function renderer(mask: (value: string) => string): Renderer {
  const shown = (value: string): string => displayIdent(mask(value));
  return {
    shown,
    quoted(value) {
      const masked = mask(value);
      const rendered = displayIdent(masked);
      return rendered === masked ? `"${masked}"` : rendered;
    },
  };
}

export interface Voice {
  readonly create: string;
  readonly createdRecord: string;
  readonly holder: string;
  readonly holderRecord: string;
  readonly identityFallback: boolean;
  readonly derivedNames: boolean;
}

export const ROLLBACK_VOICE: Voice = {
  create: 'the re-create',
  createdRecord: 'the re-created record',
  holder: 'the new resource',
  holderRecord: 'the new record',
  identityFallback: false,
  derivedNames: false,
};

export const DEPLOY_VOICE: Voice = {
  create: 'the create',
  createdRecord: 'the replacement record',
  holder: 'the resource being replaced',
  holderRecord: 'the record being replaced',
  identityFallback: true,
  derivedNames: true,
};

export function sentIdentifierIs(
  requested: Record<string, unknown>,
  recorded: Record<string, unknown> | undefined,
  observed: Record<string, unknown> | undefined,
  physicalId: string
): boolean {
  const isNameKey = (key: string): boolean => /(Name|Identifier)$/.test(key);
  if (
    !Object.keys(requested).some(
      (key) => isNameKey(key) && valueAt(requested, [key]) === physicalId
    )
  ) {
    return false;
  }
  // Include recorded keys (a dropped name is a change), not observed ones (AWS may report
  // defaulted names).
  const nameKeys = new Set(
    [...Object.keys(requested), ...Object.keys(recorded ?? {})].filter(isNameKey)
  );
  return [...nameKeys].every((key) => {
    const sent = valueAt(requested, [key]);
    return sent !== undefined && heldAt(recorded, observed, [key]).value === sent;
  });
}

const derivedEntry = (
  resourceType: string,
  file: string
): { readonly file: string; readonly source: string; derive(logicalId: string): string } => ({
  file,
  source: `generatedNameFor('${resourceType}', logicalId)`,
  derive: (id) => generatedNameFor(resourceType, id),
});

export const DERIVED_GENERATED_NAMES: Readonly<
  Record<
    string,
    { readonly file: string; readonly source: string; derive(logicalId: string): string }
  >
> = {
  'AWS::AutoScaling::AutoScalingGroup': derivedEntry(
    'AWS::AutoScaling::AutoScalingGroup',
    'asg-provider.ts'
  ),
  'AWS::Budgets::Budget': derivedEntry('AWS::Budgets::Budget', 'budgets-budget/create.ts'),
  'AWS::CodeCommit::Repository': derivedEntry(
    'AWS::CodeCommit::Repository',
    'codecommit-repository-provider.ts'
  ),
  'AWS::DynamoDB::GlobalTable': derivedEntry(
    'AWS::DynamoDB::GlobalTable',
    'dynamodb-globaltable-provider.ts'
  ),
  'AWS::Glue::Connection': derivedEntry('AWS::Glue::Connection', 'glue/connection.ts'),
  'AWS::Glue::Database': derivedEntry('AWS::Glue::Database', 'glue/database.ts'),
  'AWS::Glue::Table': derivedEntry('AWS::Glue::Table', 'glue/table-write.ts'),
  'AWS::Logs::LogGroup': derivedEntry('AWS::Logs::LogGroup', 'logs-loggroup-provider.ts'),
  'AWS::RDS::DBProxy': derivedEntry('AWS::RDS::DBProxy', 'rds-dbproxy-provider.ts'),
  'AWS::RDS::DBProxyEndpoint': derivedEntry(
    'AWS::RDS::DBProxyEndpoint',
    'rds-dbproxy-endpoint-provider.ts'
  ),
  'AWS::S3::Bucket': derivedEntry('AWS::S3::Bucket', 's3-bucket-provider.ts'),
  'AWS::Scheduler::Schedule': derivedEntry(
    'AWS::Scheduler::Schedule',
    'scheduler-schedule-provider.ts'
  ),
  'AWS::SSM::Parameter': derivedEntry('AWS::SSM::Parameter', 'ssm-parameter-provider.ts'),
};

export function replacementDerivedGeneratedNames(): Readonly<
  Record<
    string,
    { readonly file: string; readonly source: string; derive(logicalId: string): string }
  >
> {
  return DERIVED_GENERATED_NAMES;
}
