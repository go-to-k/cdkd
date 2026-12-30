/**
 * go-to-k/cdkd#9815: AWS fills members the template omits inside the entries of a list, and a list is
 * compared whole, so the capture named a property AWS had taken and `drift --revert` refused it. Every
 * list of every type is generated from the registry schemas, so a new type is covered by itself.
 * The opposite error is worse: a member the last template named, or one AWS showed before cdkd had
 * the property, still shown means the write is not applied.
 */
import { describe, expect, it } from 'vite-plus/test';
import { calculateResourceDrift } from '../../../src/analyzer/drift-calculator.js';
import { markUnappliedSentKeys } from '../../../src/deployment/deploy-engine/observed-capture-unapplied.js';
import { sentValueComparator } from '../../../src/deployment/unsettled-convergence.js';
import { PROPERTY_SCALAR_TYPES } from '../../../src/provisioning/property-scalar-types.generated.js';
import type { ResourceState } from '../../../src/types/state.js';
import { loadProviderRegistries } from '../_provider-registries.js';

const { realAws } = loadProviderRegistries();

type Bag = Record<string, unknown>;
type Kind = 's' | 'i' | 'n' | 'b';
interface Tree {
  readonly [key: string]: Tree | Kind;
}
interface ListCase {
  /** From the property's name on, `[]` for an entry. */
  readonly path: readonly string[];
  readonly changed: string;
  readonly changedKind: Kind;
  readonly filled: string;
  readonly filledKind: Kind;
}

const isTree = (node: Tree | Kind | undefined): node is Tree => typeof node === 'object';

/** One list of objects per top-level property: the first with two scalar members. */
function listsOf(tree: Tree): ListCase[] {
  const find = (node: Tree | Kind, path: readonly string[]): ListCase | undefined => {
    if (!isTree(node) || path.length > 8) return undefined;
    if (path.at(-1) === '[]') {
      const scalars = Object.entries(node).filter(
        ([key, kind]) => !isTree(kind) && kind !== 'b' && !['[]', '{}'].includes(key)
      ) as [string, Kind][];
      const [changed, filled] = scalars;
      // A tag is compared by its key, by its own rule.
      const isTag = 'Key' in node && 'Value' in node;
      if (changed && filled && !isTag) {
        return {
          path,
          changed: changed[0],
          changedKind: changed[1],
          filled: filled[0],
          filledKind: filled[1],
        };
      }
    }
    for (const [key, child] of Object.entries(node)) {
      if (key === '{}') continue;
      const found = find(child, [...path, key]);
      if (found) return found;
    }
    return undefined;
  };
  return Object.entries(tree).flatMap(([key, node]) => find(node, [key]) ?? []);
}

const scalar = (kind: Kind, n: number): unknown => (kind === 's' ? `value-${n}` : n);

function bagOf(path: readonly string[], entry: Bag): Bag {
  const build = (rest: readonly string[]): unknown => {
    const [step, ...next] = rest;
    if (step === undefined) return entry;
    return step === '[]' ? [build(next)] : { [step]: build(next) };
  };
  return build(path) as Bag;
}

async function marked(
  type: string,
  key: string,
  states: { previous: Bag; before: Bag; sent: Bag; read: Bag }
): Promise<boolean> {
  const { provider: real, provisionedBy } = realAws.getProviderFor({ resourceType: type });
  // Neither may be asked: that is an AWS call.
  const provider = Object.create(real, {
    ownUpdateInTransition: { value: undefined },
    unsettledInTransition: { value: undefined },
  }) as typeof real;
  const route = { provider, provisionedBy };
  const base = {
    physicalId: 'p-1',
    resourceType: type,
    provisionedBy,
    attributes: {},
    dependencies: [],
  };
  const prior = {
    ...base,
    properties: states.previous,
    observedProperties: states.before,
  } as ResourceState;
  const record = {
    ...base,
    properties: states.sent,
    observedProperties: structuredClone(states.read),
  } as ResourceState;
  await markUnappliedSentKeys(
    { warn: () => {} },
    route,
    'R',
    record,
    prior,
    structuredClone(states.read)
  );
  const named = [...(record.sentUnshownKeys ?? []), ...(record.unsettledProperties ?? [])];
  // Over a read proven stale the baseline takes the sent value instead.
  return (
    named.includes(key) ||
    JSON.stringify(record.observedProperties?.[key]) !== JSON.stringify(states.read[key])
  );
}

const cases = [...PROPERTY_SCALAR_TYPES].flatMap(([type, rows]) =>
  listsOf(JSON.parse(rows) as Tree).map((list) => ({ type, list }))
);

interface States {
  previous: Bag;
  before: Bag;
  sent: Bag;
  read: Bag;
}

/** Whether the drift comparison sees the stale read at all: a read-only member is never compared. */
async function isCompared(type: string, states: States): Promise<boolean> {
  const { provider } = realAws.getProviderFor({ resourceType: type });
  const cmp = await sentValueComparator(provider, type, 'p-1', states.sent);
  const bags = [states.sent, states.read].map((bag) => cmp.canonical(bag));
  const options = {
    resourceType: type,
    unorderedPaths: cmp.unorderedPaths,
    ignorePaths: cmp.ignorePaths,
    declaredProperties: states.sent,
  };
  return calculateResourceDrift(bags[0]!, bags[1]!, options).length > 0;
}

const results = async (
  states: (entry: (changed: number, filled?: number) => Bag) => States
): Promise<{ marked: string[]; shown: string[]; compared: number }> => {
  const out = { marked: [] as string[], shown: [] as string[], compared: 0 };
  for (const { type, list } of cases) {
    const entry = (changed: number, filled?: number): Bag =>
      bagOf(list.path, {
        [list.changed]: scalar(list.changedKind, changed),
        ...(filled !== undefined && { [list.filled]: scalar(list.filledKind, filled) }),
      });
    const key = list.path[0]!;
    const row = `${type} ${list.path.join('.')} ${list.changed}/${list.filled}`;
    const own = states(entry);
    if (await marked(type, key, own)) out.marked.push(row);
    else if (await isCompared(type, own)) out.shown.push(row);
    else continue;
    out.compared += 1;
  }
  return out;
};

/** Rows whose generated entry no real template or read has. */
const NOT_A_FILL = [
  // One rule names one address family, and the two are different rules.
  'AWS::EC2::SecurityGroup SecurityGroupEgress.[] CidrIp/CidrIpv6',
  'AWS::EC2::SecurityGroup SecurityGroupIngress.[] CidrIp/CidrIpv6',
  // Its own verdict pairs the entries by LoadBalancerPort, which this entry lacks.
  'AWS::ElasticLoadBalancing::LoadBalancer Listeners.[] InstancePort/InstanceProtocol',
  // The provider sends the default of each, and a real read shows it.
  'AWS::S3::Bucket IntelligentTieringConfigurations.[] Id/Prefix',
  'AWS::S3::Bucket InventoryConfigurations.[] Id/IncludedObjectVersions',
  'AWS::S3::Bucket LifecycleConfiguration.Rules.[] ExpirationDate/ExpirationInDays',
  // Its own verdict adopts the one member S3 fills in, the Id.
  'AWS::S3::Bucket NotificationConfiguration.LambdaConfigurations.[] Event/Function',
];

/** The write names another entry, and what AWS shows for it still names the one before. */
const NAMES_THE_ENTRY_BEFORE = [
  'AWS::Connect::HoursOfOperation ChildHoursOfOperations.[] Id/Name',
  'AWS::Connect::HoursOfOperation ParentHoursOfOperations.[] Id/Name',
  'AWS::DataPipeline::Pipeline PipelineObjects.[] Id/Name',
  'AWS::IoTManagedIntegrations::ManagedThing CapabilityReport.Endpoints.[].Capabilities.[] Id/Name',
  'AWS::ResilienceHub::App EventSubscriptions.[] EventType/Name',
];

describe('a list entry member only AWS shows, over every list of every type (go-to-k/cdkd#9815)', () => {
  it('sees the lists', () => {
    expect(cases.length).toBeGreaterThan(750);
  });

  it('takes the write as shown where AWS filled the member in', async () => {
    const { marked: wrong } = await results((entry) => ({
      previous: entry(1),
      before: entry(1, 7),
      sent: entry(2),
      read: entry(2, 7),
    }));
    expect(wrong.sort()).toEqual([...NOT_A_FILL, ...NAMES_THE_ENTRY_BEFORE].sort());
  });

  it('does so where the write adds the property', async () => {
    const { marked: wrong } = await results((entry) => ({
      previous: {},
      before: {},
      sent: entry(2),
      read: entry(2, 7),
    }));
    expect(wrong.sort()).toEqual(NOT_A_FILL);
  });

  it.each<[string, (entry: (changed: number, filled?: number) => Bag) => States]>([
    [
      'the previous value',
      (entry) => ({
        previous: entry(1),
        before: entry(1, 7),
        sent: entry(2),
        read: entry(1, 7),
      }),
    ],
    [
      'a member the write dropped',
      (entry) => ({
        previous: entry(2, 7),
        before: entry(2, 7),
        sent: entry(2),
        read: entry(2, 7),
      }),
    ],
    [
      'a member it had before the template named the property',
      (entry) => ({ previous: {}, before: entry(2, 7), sent: entry(2), read: entry(2, 7) }),
    ],
  ])('names the property where AWS still shows %s', async (_what, states) => {
    const { shown, compared } = await results(states);
    expect(shown).toEqual([]);
    expect(compared).toBeGreaterThan(650);
  });
});
