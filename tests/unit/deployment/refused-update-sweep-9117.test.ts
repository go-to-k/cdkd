/** go-to-k/cdkd#9117: no update of a top-level property reaches a refusal the plan did not report. */
import { AsyncLocalStorage } from 'node:async_hooks';
import { existsSync, readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vite-plus/test';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import { planCannotSettle } from '../../../src/deployment/deploy-engine/deploy-flow/plan-checks.js';
import { findRefusedInPlaceUpdates } from '../../../src/deployment/refused-in-place-updates.js';
import { prepareRemovalForUpdate } from '../../../src/provisioning/update-removal.js';
import type { CloudFormationTemplate, ResourceProvider } from '../../../src/types/resource.js';
import type { StackState } from '../../../src/types/state.js';
import { ResourceUpdateNotSupportedError } from '../../../src/utils/error-handler.js';
import { loadProviderRegistries } from '../_provider-registries.js';
import { REFUSED_IN_PLACE_UPDATES, type RefusedUpdate } from '../../../src/deployment/refused-in-place-update-rows.js';
import { REFUSING_TYPES } from './_refusal-verdicts.js';
import { SEEDS } from './_refused-update-seeds-9117.js';

vi.mock('../../../src/provisioning/describe-type.js', async (original) => ({
  ...(await original<typeof import('../../../src/provisioning/describe-type.js')>()),
  scheduleDescribeType: () => ({
    promise: Promise.reject(new Error('offline')),
    promote: () => undefined,
    cancel: () => false,
  }),
}));

type Bag = Record<string, unknown>;

interface Update {
  readonly property: string;
  readonly before: Bag;
  readonly after: Bag;
}

/** Refusals the plan need not report, for the updates `when` names. One nothing hits fails the test. */
const EXCEPTIONS: Readonly<Record<string, { why: string; when: (update: Update) => boolean }>> = {
  ...Object.fromEntries(
    ['TargetOnDemandCapacity', 'TargetSpotCapacity'].map((name) => [
      `AWS::EMR::InstanceFleetConfig#${name}`,
      {
        why: 'the scalar conversion before the plan refuses a capacity that is not a number',
        when: ({ after }: Update) => typeof after[name] !== 'number',
      },
    ])
  ),
  'AWS::Glue::Table#TableInput': {
    why: 'no table is created without a TableInput, so no record lacks one',
    when: ({ before }) => before['TableInput'] === undefined,
  },
};

const PROVISIONING_ERROR =
  'thrown as a ProvisioningError, which the sweep cannot tell from an input check';
/** Rows whose refusal the sweep does not see when the table is empty. */
const UNSEEN_ROWS: Readonly<Record<string, string>> = {
  'AWS::ApiGatewayV2::Integration#IntegrationSubtype': PROVISIONING_ERROR,
  ...Object.fromEntries(
    ['InstanceType', 'EbsOptimized', 'Affinity', 'HostId', 'KernelId', 'RamdiskId', 'BlockDeviceMappings', 'PrivateDnsNameOptions'].map(
      (name) => [`AWS::EC2::Instance#${name}`, PROVISIONING_ERROR]
    )
  ),
  'AWS::Cognito::UserPool#Schema':
    'refused after a read of the pool, which the sweep takes for a sent update',
  'AWS::EC2::NatGateway#AvailabilityZoneAddresses': PROVISIONING_ERROR,
  'AWS::KinesisFirehose::DeliveryStream#IcebergDestinationConfiguration':
    'the last destination key, so a switch from it is seen under the key that is added',
  'AWS::Lambda::Function#AcceleratorConfig': PROVISIONING_ERROR,
};

const { realAws } = loadProviderRegistries();
const schemaFile = (type: string) => `tests/fixtures/cfn-schemas/${type.replaceAll('::', '-')}.json`;
const TYPES = realAws
  .getRegisteredTypes()
  .filter((type) => realAws.getProviderType(type) === 'sdk' && existsSync(schemaFile(type)))
  .sort();

const awsCalled = new AsyncLocalStorage<() => void>();
const restore: Array<() => void> = [];
beforeAll(async () => {
  process.env['AWS_REGION'] = 'us-east-1';
  vi.useFakeTimers();
  const { dependencies } = JSON.parse(readFileSync('package.json', 'utf8')) as { dependencies: Bag };
  const bases = new Set<{ send: unknown }>();
  for (const name of Object.keys(dependencies).filter((dep) => dep.startsWith('@aws-sdk/client-'))) {
    for (const [key, value] of Object.entries((await import(name)) as Bag)) {
      if (!key.endsWith('Client') || typeof value !== 'function') continue;
      const base = Object.getPrototypeOf(value.prototype) as { send?: unknown };
      if (typeof base.send === 'function') bases.add(base as { send: unknown });
    }
  }
  expect(bases.size).toBeGreaterThan(0);
  for (const base of bases) {
    const { send } = base;
    restore.push(() => (base.send = send));
    // Fails for good, so an update holding a lock for its type lets the next one run.
    base.send = () => {
      awsCalled.getStore()?.();
      return Promise.reject(
        Object.assign(new Error('AWS was called'), {
          name: 'ValidationException',
          $metadata: { httpStatusCode: 400 },
        })
      );
    };
  }
});
afterAll(() => {
  restore.forEach((undo) => undo());
  vi.useRealTimers();
});

function updatesOf(type: string): Update[] {
  const schema = JSON.parse(readFileSync(schemaFile(type), 'utf8')) as {
    properties: string[];
    readOnlyProperties?: string[];
    nestedProperties?: Record<string, string[]>;
  };
  return schema.properties
    .filter((name) => schema.readOnlyProperties?.includes(name) !== true)
    .flatMap((property) => {
      const block = (value: string): Bag =>
        Object.fromEntries((schema.nestedProperties?.[property] ?? ['Name']).map((key) => [key, value]));
      const values = SEEDS[type]?.values?.[property];
      const shapes: ReadonlyArray<readonly [unknown, unknown]> = [
        ...(values ? [values] : []),
        ['one', 'two'],
        [1, 2],
        [true, false],
        [['one'], ['two']],
        [block('one'), block('two')],
        [[block('one')], [block('two')]],
      ];
      return (SEEDS[type]?.bases ?? [{}]).flatMap((base) => {
        const { [property]: _own, ...rest } = base;
        return shapes.flatMap(([one, two]) => [
          { property, before: { ...rest, [property]: one }, after: { ...rest, [property]: two } },
          { property, before: { ...rest, [property]: one }, after: rest },
          { property, before: rest, after: { ...rest, [property]: one } },
        ]);
      });
    });
}

/** `sent` = AWS was called, `quiet` = nothing to send, `invalid` = stopped by an input check. */
type Outcome = 'replaced' | 'planned' | 'sent' | 'quiet' | 'refused' | 'excused' | 'invalid';

async function sweep(type: string, provider: Pick<ResourceProvider, 'update'> & object) {
  const updates = updatesOf(type);
  const physicalId = SEEDS[type]?.physicalId ?? 'p';
  const id = (index: number) => `R${index}`;
  const record = (properties: Bag) => ({
    physicalId,
    resourceType: type,
    properties,
    attributes: {},
    dependencies: [],
    provisionedBy: 'sdk',
  });
  const state = {
    version: 19,
    stackName: 'S',
    region: 'us-east-1',
    resources: Object.fromEntries(updates.map(({ before }, i) => [id(i), record(before)])),
    outputs: {},
    lastModified: 0,
  } as unknown as StackState;
  const template = {
    Resources: Object.fromEntries(updates.map(({ after }, i) => [id(i), { Type: type, Properties: after }])),
  } as unknown as CloudFormationTemplate;
  const changes = await new DiffCalculator().calculateDiff(state, template, (value: unknown) =>
    Promise.resolve(value)
  );
  const planned = new Set(
    (
      await findRefusedInPlaceUpdates({
        changes,
        stateResources: state.resources,
        template,
        stackRegion: 'us-east-1',
        routesToCloudControl: () => false,
        cannotSettle: planCannotSettle,
        replace: false,
        forceStatefulRecreation: false,
      })
    ).map(({ logicalId }) => logicalId)
  );
  const outcomes = new Map<string, Outcome[]>();
  for (const [i, { property, before, after }] of updates.entries()) {
    const change = changes.get(id(i));
    if (change?.changeType !== 'UPDATE' || !change.propertyChanges?.length) continue;
    const seen = outcomes.get(property) ?? [];
    outcomes.set(property, seen);
    if (change.propertyChanges.some((pc) => pc.requiresReplacement) || planned.has(id(i))) {
      seen.push(planned.has(id(i)) ? 'planned' : 'replaced');
      continue;
    }
    const { properties, context } = prepareRemovalForUpdate(
      provider as ResourceProvider,
      type,
      structuredClone(after),
      structuredClone(before)
    );
    const excused = EXCEPTIONS[`${type}#${property}`]?.when({ property, before, after }) === true;
    let reached = false;
    let settled = false;
    let refused = false;
    let failed = false;
    awsCalled.run(
      () => (reached = true),
      () => {
        provider
          .update(id(i), physicalId, type, properties, structuredClone(before), {
            maskSecrets: (text: string) => text,
            ...context,
          })
          .then(
            () => (settled = true),
            (error: unknown) => {
              settled = true;
              failed = true;
              refused = !reached && error instanceof ResourceUpdateNotSupportedError;
            }
          );
      }
    );
    // A provider may pace its first call with a timer.
    for (let wait = 0; !reached && !settled; wait = 60_000) await vi.advanceTimersByTimeAsync(wait);
    seen.push(reached ? 'sent' : refused ? (excused ? 'excused' : 'refused') : failed ? 'invalid' : 'quiet');
  }
  return outcomes;
}

const withOutcome = (type: string, outcomes: ReadonlyMap<string, Outcome[]>, outcome: Outcome): string[] =>
  [...outcomes].filter(([, seen]) => seen.includes(outcome)).map(([property]) => `${type}#${property}`);

/** Updates get as far as `update()`, and an input check stops every one of them. */
const neverJudged = (type: string, outcomes: ReadonlyMap<string, Outcome[]>): string[] =>
  [...outcomes]
    .filter(([, seen]) => {
      const asked = seen.filter((one) => one !== 'replaced' && one !== 'planned');
      return asked.length > 0 && asked.every((one) => one === 'invalid');
    })
    .map(([property]) => `${type}#${property}`);

const providerOf = (type: string) => realAws.getProviderFor({ resourceType: type }).provider;

const ROW_TYPES = [...REFUSED_IN_PLACE_UPDATES.keys()];
const ROWS = [...REFUSED_IN_PLACE_UPDATES].flatMap(([type, rows]) =>
  rows.map(({ property }) => `${type}#${property}`)
);

async function withoutTable<T>(run: () => Promise<T>): Promise<T> {
  const table = REFUSED_IN_PLACE_UPDATES as Map<string, readonly RefusedUpdate[]>;
  const rows = [...table];
  table.clear();
  try {
    return await run();
  } finally {
    for (const [type, list] of rows) table.set(type, list);
  }
}

describe('every top-level property (go-to-k/cdkd#9117)', () => {
  it('is refused at the plan or not at all', { timeout: 60_000 }, async () => {
    const missed: string[] = [];
    const excused: string[] = [];
    const unjudged: string[] = [];
    let sent = 0;
    for (const type of TYPES) {
      const outcomes = await sweep(type, providerOf(type));
      missed.push(...withOutcome(type, outcomes, 'refused'));
      excused.push(...withOutcome(type, outcomes, 'excused'));
      if (REFUSING_TYPES.includes(type)) unjudged.push(...neverJudged(type, outcomes));
      sent += [...outcomes.values()].flat().filter((outcome) => outcome === 'sent').length;
    }
    expect(REFUSING_TYPES.filter((type) => !TYPES.includes(type))).toEqual([]);
    expect(sent).toBeGreaterThan(12_000);
    expect(unjudged, 'Give the type a base bag or values in _refused-update-seeds-9117.ts.').toEqual([]);
    expect(missed, 'Add a row to refused-in-place-update-rows.ts.').toEqual([]);
    expect(excused.sort()).toEqual(Object.keys(EXCEPTIONS).sort());
  });

  it('sees every row when the table is empty', { timeout: 60_000 }, async () => {
    const seen: string[] = [];
    for (const type of ROW_TYPES) {
      const outcomes = await withoutTable(() => sweep(type, providerOf(type)));
      seen.push(...withOutcome(type, outcomes, 'refused'));
    }
    expect(ROWS.filter((row) => !seen.includes(row)).sort()).toEqual(Object.keys(UNSEEN_ROWS).sort());
  });

  it.each([
    ['AWS::EC2::NatGateway', 'SubnetId', 'MaxDrainDurationSeconds'],
    ['AWS::ApiGatewayV2::Integration', 'ApiId', 'ConnectionType'],
  ])('catches %s refusing one more property after its %s check: %s', async (type, needs, key) => {
    const provider = providerOf(type);
    const guarded = Object.create(provider) as ResourceProvider;
    guarded.update = async (logicalId, physicalId, resourceType, properties, previous, context) => {
      if (properties[needs] != null && JSON.stringify(properties[key]) !== JSON.stringify(previous[key])) {
        throw new ResourceUpdateNotSupportedError(resourceType, logicalId, key);
      }
      return provider.update(logicalId, physicalId, resourceType, properties, previous, context);
    };
    expect(withOutcome(type, await sweep(type, provider), 'refused')).toEqual([]);
    expect(withOutcome(type, await sweep(type, guarded), 'refused')).toEqual([`${type}#${key}`]);
  });
});
