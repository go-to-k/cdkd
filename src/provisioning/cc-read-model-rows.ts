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
  /** Other bags that say what the resource held or declared. Compare only. */
  readonly onRecord: readonly Readonly<Json>[];
}

export interface CcReadModelRow {
  readonly evidence: string;
  readonly apply: (input: RowInput) => JsonPatchOp[];
  readonly namedIn?: (refusal: string) => string[];
  /** Whether the row acts on this update, so that it must not go out without the live model. */
  readonly needsModel: (input: Omit<RowInput, 'live' | 'named' | 'onRecord'>) => boolean;
  /** Completes "the update needs the model to ...". */
  readonly purpose: string;
}

const touches = (patch: readonly JsonPatchOp[], key: string): boolean =>
  patch.some((op) => parsePointer(op.path)?.[0] === key);

const reaches = (patch: readonly JsonPatchOp[], at: readonly string[]): boolean =>
  patch.some((op) => isPrefix(parsePointer(op.path)!, at));

const isSet = (value: unknown): boolean => value !== undefined && value !== null;

const isEmptyList = (value: unknown): boolean => Array.isArray(value) && value.length === 0;

/**
 * A value AWS derived from `driver` is left out when `driver` changes, so AWS derives it again; a
 * declared one is sent as declared where AWS holds another.
 */
function derivedFrom(
  driver: string,
  member: readonly string[]
): Pick<CcReadModelRow, 'needsModel' | 'apply'> {
  const needsModel: CcReadModelRow['needsModel'] = ({ patch }) =>
    touches(patch, driver) && !reaches(patch, member);
  const apply: CcReadModelRow['apply'] = ({ patch, desired, live }) => {
    if (!touches(patch, driver) || reaches(patch, member)) return [...patch];
    const path = toPointer(member);
    const declared = valueAtIndexed(desired, member);
    const held = valueAtIndexed(live, member);
    if (!isSet(declared)) {
      const moves = !isDeepStrictEqual(desired[driver], live[driver]);
      return moves && isSet(held) ? [...patch, { op: 'remove', path }] : [...patch];
    }
    if (isDeepStrictEqual(declared, held)) return [...patch];
    const parent = valueAtIndexed(live, member.slice(0, -1));
    return isPlainObject(parent) ? [...patch, { op: 'add', path, value: declared }] : [...patch];
  };
  return { needsModel, apply };
}

/**
 * The read model lists every attribute with its default, and AWS refuses to reset some of them:
 * drop only the keys the template dropped. `previous` can be AWS's own full list, so a key a refusal
 * names stays too, but only while unset: a value the template set and dropped must stay refused.
 */
function wholeAttributeList(key: string): CcReadModelRow['apply'] {
  const keyOf = (entry: unknown): unknown => (isPlainObject(entry) ? entry['Key'] : undefined);
  const list = (bag: Readonly<Json> | undefined): unknown[] =>
    Array.isArray(bag?.[key]) ? bag[key] : [];
  return ({ patch, previous, live, named }) => {
    if (!touches(patch, key) || !Array.isArray(live[key])) return [...patch];
    const written = list(appliedModel({ ...live }, patch));
    const own = new Set(written.map(keyOf));
    const unset = new Set(
      list(live)
        .filter((entry) => isPlainObject(entry) && !isSet(entry['Value'] || undefined))
        .map(keyOf)
    );
    const dropped = new Set(
      list(previous)
        .map(keyOf)
        .filter((k) => !(named.has(String(k)) && unset.has(k)))
    );
    const kept = (k: unknown): boolean => !own.has(k) && !dropped.has(k);
    const value = [...list(live).filter((entry) => kept(keyOf(entry))), ...written];
    return [
      ...patch.filter((op) => parsePointer(op.path)?.[0] !== key),
      { op: 'add', path: toPointer([key]), value: structuredClone(value) },
    ];
  };
}

const extended = (bag: Readonly<Json>, via: string): boolean =>
  Array.isArray(bag[via]) && bag[via].length > 0;

/** The read model mixes definitions inherited through `via` into the type's own maps. */
function withoutInherited(via: string, maps: readonly string[]): CcReadModelRow['apply'] {
  return ({ patch, desired, live }) => {
    if (!extended(live, via) && !extended(desired, via)) return [...patch];
    let out = [...patch];
    for (const key of maps) {
      const held = live[key];
      if (!isPlainObject(held) || reaches(out, [key])) continue;
      const declared = isPlainObject(desired[key]) ? desired[key] : {};
      const inherited = Object.keys(held).filter((name) => !Object.hasOwn(declared, name));
      if (inherited.length === 0) continue;
      const whole = inherited.length === Object.keys(held).length && desired[key] === undefined;
      const gone = whole ? [[key]] : inherited.map((name) => [key, name]);
      out = out.filter((op) => !gone.some((at) => isPrefix(at, parsePointer(op.path)!)));
      out.push(...gone.map((at): JsonPatchOp => ({ op: 'remove', path: toPointer(at) })));
    }
    return out;
  };
}

const TWIN_DEFINITIONS = [
  'CompositeComponentTypes',
  'ExtendsFrom',
  'Functions',
  'IsSingleton',
  'PropertyDefinitions',
  'PropertyGroups',
];

/** AWS fills only its `Is...` flags with `false`. A default value with any member is set. */
const isReadBackFill = (value: unknown, key: string): boolean =>
  (value === false && /^Is[A-Z]/.test(key)) ||
  value === null ||
  (Array.isArray(value) && value.length === 0) ||
  (isPlainObject(value) &&
    (key !== 'DefaultValue' || Object.keys(value).length === 0) &&
    Object.entries(value).every(([k, v]) => isReadBackFill(v, k)));

/** Whether `held` is `declared` plus only the empty members and `false` AWS reads back. */
function isDeclaredPlusFill(held: unknown, declared: unknown): boolean {
  if (Array.isArray(held) && Array.isArray(declared)) {
    return (
      held.length === declared.length &&
      held.every((entry, i) => isDeclaredPlusFill(entry, declared[i]))
    );
  }
  if (isPlainObject(held) && isPlainObject(declared)) {
    return (
      Object.keys(declared).every((key) => Object.hasOwn(held, key)) &&
      Object.entries(held).every(([key, value]) =>
        Object.hasOwn(declared, key)
          ? isDeclaredPlusFill(value, declared[key])
          : isReadBackFill(value, key)
      )
    );
  }
  return isDeepStrictEqual(held, declared);
}

const changesOnlyTags = (patch: readonly JsonPatchOp[], desired: Readonly<Json>): boolean =>
  patch.every((op) => {
    const key = parsePointer(op.path)?.[0] ?? '';
    // cdkd's own removal of an empty read-back member may ride along.
    const cleanup = op.op === 'remove' && TWIN_DEFINITIONS.includes(key) && !isSet(desired[key]);
    return key === 'Tags' || cleanup;
  });

/**
 * Any difference from the template's definitions makes the handler update them, which AWS refuses
 * while the type is in use. A definition changed outside the template is left as it is.
 */
function definitionsAsDeclared(before: CcReadModelRow['apply']): CcReadModelRow['apply'] {
  return (input) => {
    const patch = before(input);
    const { desired, live } = input;
    if (!changesOnlyTags(input.patch, desired)) return patch;
    const sent = appliedModel({ ...live }, patch);
    if (sent === undefined) return patch;
    const respelled = TWIN_DEFINITIONS.flatMap((key): JsonPatchOp[] => {
      const held = sent[key];
      if (held === undefined) return [];
      const path = toPointer([key]);
      if (!isSet(desired[key])) return isReadBackFill(held, key) ? [{ op: 'remove', path }] : [];
      if (isDeepStrictEqual(held, desired[key]) || !isDeclaredPlusFill(held, desired[key])) {
        return [];
      }
      return [{ op: 'replace', path, value: structuredClone(desired[key]) }];
    });
    const whole = new Set(respelled.map((op) => op.path.slice(1)));
    return [...patch.filter((op) => !whole.has(parsePointer(op.path)?.[0] ?? '')), ...respelled];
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

/**
 * AWS refuses an update whose `key` lacks a member the read model shows. A declared member the
 * template drops stays refused, as in CloudFormation, unless AWS already holds its default.
 */
function withHeldMembers(
  key: string,
  defaults: Readonly<Record<string, readonly unknown[]>>
): Pick<CcReadModelRow, 'needsModel' | 'apply'> {
  return {
    needsModel: ({ patch }) => touches(patch, key),
    apply: ({ patch, desired, previous, live }) => {
      const held = live[key];
      const sent = appliedModel({ ...live }, patch)?.[key];
      const declared = desired[key];
      if (!touches(patch, key) || !isPlainObject(held) || !isPlainObject(sent)) return [...patch];
      if (!isPlainObject(declared)) return [...patch];
      const before = isPlainObject(previous[key]) ? previous[key] : {};
      const carried = Object.keys(held).filter(
        (name) =>
          !isSet(sent[name]) &&
          !isSet(declared[name]) &&
          isSet(held[name]) &&
          (!isSet(before[name]) ||
            isEmptyList(held[name]) ||
            (defaults[name] ?? []).some((value) => isDeepStrictEqual(value, held[name])))
      );
      if (carried.length === 0) return [...patch];
      const paths = new Set(carried.map((name) => toPointer([key, name])));
      return [
        ...patch.filter((op) => !paths.has(op.path)),
        ...(patch.some((op) => op.path === toPointer([key]))
          ? carried.map((name): JsonPatchOp => ({
              op: 'add',
              path: toPointer([key, name]),
              value: structuredClone(held[name]),
            }))
          : []),
      ];
    },
  };
}

/**
 * A cluster without a public endpoint reads back an empty CIDR list. Once the endpoint is on, EKS
 * refuses that list as well as a request without it, so EKS's own default is sent. Never where a
 * record holds a narrower list: the refusal then tells the user to declare one.
 */
const withOpenedEndpointCidrs =
  (apply: CcReadModelRow['apply']): CcReadModelRow['apply'] =>
  (input) => {
    const out = apply(input);
    const at = ['ResourcesVpcConfig', 'PublicAccessCidrs'];
    const sent = appliedModel({ ...input.live }, out)?.[at[0]!];
    if (!touches(out, at[0]!) || !isPlainObject(sent) || sent['EndpointPublicAccess'] !== true) {
      return out;
    }
    const opened = ['0.0.0.0/0'];
    const narrowed = [input.previous, ...input.onRecord].some((bag) => {
      const held = valueAtIndexed(bag, at);
      return isSet(held) && !isEmptyList(held) && !isDeepStrictEqual(held, opened);
    });
    const undeclared = !isSet(valueAtIndexed(input.desired, at));
    return isEmptyList(sent['PublicAccessCidrs']) && undeclared && !narrowed
      ? [
          ...out.filter((op) => op.path !== toPointer(at)),
          { op: 'add', path: toPointer(at), value: opened },
        ]
      : out;
  };

const eksVpcConfig = withHeldMembers('ResourcesVpcConfig', {
  ControlPlaneEgressMode: ['AWS_MANAGED'],
  EndpointPrivateAccess: [false],
  EndpointPublicAccess: [true],
  PublicAccessCidrs: [['0.0.0.0/0']],
  SecurityGroupIds: [[]],
});

/** The read model lists what AWS assigned for a count, and the handler takes the list over the count. */
function withoutAssignedLists(
  lists: Readonly<Record<string, string>>
): Pick<CcReadModelRow, 'needsModel' | 'apply'> {
  const dropped = ({
    patch,
    desired,
  }: Pick<Parameters<CcReadModelRow['apply']>[0], 'patch' | 'desired'>): string[] =>
    Object.entries(lists)
      .filter(
        ([key, list]) => touches(patch, key) && !isSet(desired[list]) && !touches(patch, list)
      )
      .map(([, list]) => list);
  return {
    needsModel: (args) => dropped(args).length > 0,
    apply: ({ patch, desired, live }) => [
      ...patch,
      ...dropped({ patch, desired })
        .filter((list) => isSet(live[list]))
        .map((list) => ({ op: 'remove' as const, path: toPointer([list]) })),
    ],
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
      purpose: 'leave out the hook port AWS derived from the old protocol',
      ...derivedFrom('ProtocolConfiguration', [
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
    'AWS::EC2::NetworkInterface',
    {
      evidence:
        'SecondaryPrivateIpAddressCount 1 to 2: "can only be assigned when no secondary private IP address is specified in PrivateIpAddresses"; Ipv4PrefixCount and Ipv6PrefixCount 1 to 2: SUCCESS with one prefix held; each applies, up and down, with its read-back list removed; Ipv6AddressCount applies alone',
      purpose: 'leave out the addresses AWS assigned for the old count',
      ...withoutAssignedLists({
        SecondaryPrivateIpAddressCount: 'PrivateIpAddresses',
        Ipv4PrefixCount: 'Ipv4Prefixes',
        Ipv6PrefixCount: 'Ipv6Prefixes',
      }),
    },
  ],
  [
    'AWS::EC2::Route',
    {
      evidence:
        'VPC endpoint to network interface: "The request must contain exactly one of gatewayId, ..."; with the read-back GatewayId removed the route moves',
      purpose: 'leave out the GatewayId AWS reads back beside a VPC endpoint',
      needsModel: ({ patch }) => touches(patch, 'VpcEndpointId') && !reaches(patch, ['GatewayId']),
      apply: routeTargetAlias(),
    },
  ],
  [
    'AWS::EKS::Cluster',
    {
      evidence:
        'EndpointPrivateAccess false to true with only the declared members: "The new template must include all the properties specified in the previous template, property "PublicAccessCidrs" missing"; with the read-back SecurityGroupIds [] and PublicAccessCidrs the update is accepted; with a read-back PublicAccessCidrs [] and the public endpoint turned on: "The publicAccessCidrs list should not be empty"',
      purpose: 'keep the ResourcesVpcConfig members the template does not declare',
      needsModel: eksVpcConfig.needsModel,
      apply: withOpenedEndpointCidrs(eksVpcConfig.apply),
    },
  ],
  [
    'AWS::EKS::Nodegroup',
    {
      evidence:
        'Version changed or removed: "Requested release version 1.35.11-20261216 is not valid for kubernetes version 1.36"; without the read-back ReleaseVersion EKS moves both',
      purpose: 'move ReleaseVersion with Version',
      ...derivedFrom('Version', ['ReleaseVersion']),
    },
  ],
  [
    'AWS::ElasticLoadBalancingProxy::Proxy',
    {
      evidence:
        '"Cannot remove proxy attribute(s) [waf.web_acl_arn] because the service does not expose a default value"; the list without only the dropped key resets that key',
      purpose: 'keep the attributes the template does not list',
      needsModel: ({ patch }) => touches(patch, 'Attributes'),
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
        '"Child component type cannot override parent property definition type", or, with only the property definitions left out, "propertyDefinitions do not contain propertyName" for an inherited group; without any inherited entry the update applies. A tag change of a type an entity uses: "Cannot update the component type ... since it is attached to entities"; with every definition as the template has it the tags change',
      purpose: 'send the definitions as the template declares them',
      needsModel: ({ patch, desired, previous }) =>
        extended(desired, 'ExtendsFrom') ||
        extended(previous, 'ExtendsFrom') ||
        changesOnlyTags(patch, desired),
      apply: definitionsAsDeclared(
        withoutInherited('ExtendsFrom', [
          'CompositeComponentTypes',
          'Functions',
          'PropertyDefinitions',
          'PropertyGroups',
        ])
      ),
    },
  ],
]);

export function hasCcReadModelRow(resourceType: string): boolean {
  return CC_READ_MODEL_ROWS.has(resourceType);
}

export function namedByCcReadModelRow(resourceType: string, refusal: string): string[] {
  return CC_READ_MODEL_ROWS.get(resourceType)?.namedIn?.(refusal) ?? [];
}

/** What the row needs the live model for in this update; undefined when it changes nothing. */
export function ccReadModelRowPurpose(
  resourceType: string,
  patch: readonly JsonPatchOp[],
  desired: Readonly<Json>,
  previous: Readonly<Json>
): string | undefined {
  const row = CC_READ_MODEL_ROWS.get(resourceType);
  return row?.needsModel({ patch, desired, previous }) === true ? row.purpose : undefined;
}

export function withCcReadModelRow(
  resourceType: string,
  patch: readonly JsonPatchOp[],
  desired: Readonly<Json>,
  previous: Readonly<Json>,
  live: Json | undefined,
  named: ReadonlySet<string>,
  onRecord: readonly Readonly<Json>[] = []
): JsonPatchOp[] {
  const row = CC_READ_MODEL_ROWS.get(resourceType);
  if (row === undefined || live === undefined || patch.length === 0) return [...patch];
  if (patch.some((op) => parsePointer(op.path) === undefined)) return [...patch];
  return row.apply({ patch, desired, previous, live, named, onRecord });
}
