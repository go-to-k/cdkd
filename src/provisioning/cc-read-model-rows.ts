import { isDeepStrictEqual } from 'node:util';
import type { JsonPatchOp } from './json-patch-generator.js';
import {
  appliedModel,
  isPlainObject,
  isPrefix,
  parsePointer,
  toPointer,
  valueAtIndexed,
  type Json,
} from './cc-patch-model.js';

interface RowInput {
  readonly patch: readonly JsonPatchOp[];
  readonly desired: Readonly<Json>;
  readonly previous: Readonly<Json>;
  readonly live: Readonly<Json>;
  /** What `namedIn` read from this update's refusals. */
  readonly named: ReadonlySet<string>;
}

export interface CcReadModelRow {
  readonly evidence: string;
  readonly apply: (input: RowInput) => JsonPatchOp[];
  readonly namedIn?: (refusal: string) => string[];
}

const touches = (patch: readonly JsonPatchOp[], key: string): boolean =>
  patch.some((op) => parsePointer(op.path)?.[0] === key);

const reaches = (patch: readonly JsonPatchOp[], at: readonly string[]): boolean =>
  patch.some((op) => isPrefix(parsePointer(op.path)!, at));

const isSet = (value: unknown): boolean => value !== undefined && value !== null;

/** A value AWS derived from `driver` is left out when `driver` changes, so AWS derives it again. */
function derivedFrom(driver: string, member: readonly string[]): CcReadModelRow['apply'] {
  return ({ patch, desired, live }) => {
    if (!touches(patch, driver) || reaches(patch, member)) return [...patch];
    if (isDeepStrictEqual(desired[driver], live[driver])) return [...patch];
    if (isSet(valueAtIndexed(desired, member)) || !isSet(valueAtIndexed(live, member))) {
      return [...patch];
    }
    return [...patch, { op: 'remove', path: toPointer(member) }];
  };
}

/**
 * The read model lists every attribute with its default, and AWS refuses to reset some of them:
 * drop only the keys the template dropped. `previous` can be AWS's own full list, so the keys a
 * refusal names stay as well.
 */
function wholeAttributeList(key: string): CcReadModelRow['apply'] {
  const keyOf = (entry: unknown): unknown => (isPlainObject(entry) ? entry['Key'] : undefined);
  const list = (bag: Readonly<Json> | undefined): unknown[] =>
    Array.isArray(bag?.[key]) ? bag[key] : [];
  return ({ patch, previous, live, named }) => {
    if (!touches(patch, key) || !Array.isArray(live[key])) return [...patch];
    const written = list(appliedModel({ ...live }, patch));
    const own = new Set(written.map(keyOf));
    const dropped = new Set(
      list(previous)
        .map(keyOf)
        .filter((k) => !named.has(String(k)))
    );
    const kept = (k: unknown): boolean => !own.has(k) && !dropped.has(k);
    const value = [...list(live).filter((entry) => kept(keyOf(entry))), ...written];
    return [
      ...patch.filter((op) => parsePointer(op.path)?.[0] !== key),
      { op: 'add', path: toPointer([key]), value: structuredClone(value) },
    ];
  };
}

/** The read model mixes definitions inherited through `via` into the type's own maps. */
function withoutInherited(via: string, maps: readonly string[]): CcReadModelRow['apply'] {
  const extended = (bag: Readonly<Json>): boolean => Array.isArray(bag[via]) && bag[via].length > 0;
  return ({ patch, desired, live }) => {
    if (!extended(live) && !extended(desired)) return [...patch];
    let out = [...patch];
    for (const key of maps) {
      const held = live[key];
      if (!isPlainObject(held) || reaches(out, [key])) continue;
      const declared = isPlainObject(desired[key]) ? desired[key] : {};
      const inherited = Object.keys(held).filter((name) => !Object.hasOwn(declared, name));
      if (inherited.length === 0) continue;
      const gone =
        inherited.length === Object.keys(held).length ? [[key]] : inherited.map((n) => [key, n]);
      out = out.filter((op) => !gone.some((at) => isPrefix(at, parsePointer(op.path)!)));
      out.push(...gone.map((at): JsonPatchOp => ({ op: 'remove', path: toPointer(at) })));
    }
    return out;
  };
}

/** A VPC endpoint target is read back under GatewayId too, a second target beside a new one. */
function routeTargetAlias(): CcReadModelRow['apply'] {
  const alias = 'GatewayId';
  return ({ patch, desired, live }) => {
    const aliased = isSet(live[alias]) && live[alias] === live['VpcEndpointId'];
    if (!aliased || isSet(desired[alias]) || touches(patch, alias)) return [...patch];
    if (!touches(patch, 'VpcEndpointId')) return [...patch];
    return [...patch, { op: 'remove', path: toPointer([alias]) }];
  };
}

/** Add a row only by measurement: no schema shows these relations. */
export const CC_READ_MODEL_ROWS: ReadonlyMap<string, CcReadModelRow> = new Map<
  string,
  CcReadModelRow
>([
  [
    'AWS::BedrockAgentCore::Runtime',
    {
      evidence:
        'MCP removed: with the read-back hook port the update keeps 8000, without it AWS derives 8080 as CloudFormation does',
      apply: derivedFrom('ProtocolConfiguration', [
        'HooksConfiguration',
        'Build',
        'Warmup',
        'Action',
        'HttpPost',
        'Port',
      ]),
    },
  ],
  [
    'AWS::EC2::Route',
    {
      evidence:
        'VPC endpoint to network interface: "The request must contain exactly one of gatewayId, ..."; with the read-back GatewayId removed the route moves',
      apply: routeTargetAlias(),
    },
  ],
  [
    'AWS::EKS::Nodegroup',
    {
      evidence:
        'Version changed or removed: "Requested release version 1.35.11-20261216 is not valid for kubernetes version 1.36"; without the read-back ReleaseVersion EKS moves both',
      apply: derivedFrom('Version', ['ReleaseVersion']),
    },
  ],
  [
    'AWS::ElasticLoadBalancingProxy::Proxy',
    {
      evidence:
        '"Cannot remove proxy attribute(s) [waf.web_acl_arn] because the service does not expose a default value"; the list without only the dropped key resets that key',
      apply: wholeAttributeList('Attributes'),
      namedIn: (refusal) =>
        [...refusal.matchAll(/Cannot remove proxy attribute\(s\) \[([^\]]+)\]/g)].flatMap((m) =>
          m[1]!.split(',').map((name) => name.trim())
        ),
    },
  ],
  [
    'AWS::IoTTwinMaker::ComponentType',
    {
      evidence:
        '"Child component type cannot override parent property definition type", or, with only the property definitions left out, "propertyDefinitions do not contain propertyName" for an inherited group; without any inherited entry the update applies',
      apply: withoutInherited('ExtendsFrom', [
        'CompositeComponentTypes',
        'Functions',
        'PropertyDefinitions',
        'PropertyGroups',
      ]),
    },
  ],
]);

export function hasCcReadModelRow(resourceType: string): boolean {
  return CC_READ_MODEL_ROWS.has(resourceType);
}

export function namedByCcReadModelRow(resourceType: string, refusal: string): string[] {
  return CC_READ_MODEL_ROWS.get(resourceType)?.namedIn?.(refusal) ?? [];
}

export function withCcReadModelRow(
  resourceType: string,
  patch: readonly JsonPatchOp[],
  desired: Readonly<Json>,
  previous: Readonly<Json>,
  live: Json | undefined,
  named: ReadonlySet<string>
): JsonPatchOp[] {
  const row = CC_READ_MODEL_ROWS.get(resourceType);
  if (row === undefined || live === undefined || patch.length === 0) return [...patch];
  if (patch.some((op) => parsePointer(op.path) === undefined)) return [...patch];
  return row.apply({ patch, desired, previous, live, named });
}
