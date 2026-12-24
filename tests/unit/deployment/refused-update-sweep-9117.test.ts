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

vi.mock('../../../src/provisioning/describe-type.js', async (original) => ({
  ...(await original<typeof import('../../../src/provisioning/describe-type.js')>()),
  scheduleDescribeType: () => ({
    promise: Promise.reject(new Error('offline')),
    promote: () => undefined,
    cancel: () => false,
  }),
}));

type Bag = Record<string, unknown>;

/** `<type>#<property>`: why the plan need not report it. An entry nothing hits fails the test. */
const EXCEPTIONS: Readonly<Record<string, string>> = Object.fromEntries(
  ['TargetOnDemandCapacity', 'TargetSpotCapacity'].map((name) => [
    `AWS::EMR::InstanceFleetConfig#${name}`,
    'a capacity that is not a number, which the scalar conversion before the plan refuses',
  ])
);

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

interface Update {
  readonly property: string;
  readonly before: Bag;
  readonly after: Bag;
}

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
      const shapes: ReadonlyArray<readonly [unknown, unknown]> = [
        ['one', 'two'],
        [1, 2],
        [true, false],
        [['one'], ['two']],
        [block('one'), block('two')],
      ];
      return shapes.flatMap(([one, two]) => [
        { property, before: { [property]: one }, after: { [property]: two } },
        { property, before: { [property]: one }, after: {} },
        { property, before: {}, after: { [property]: one } },
      ]);
    });
}

async function unplanned(type: string, provider: Pick<ResourceProvider, 'update'> & object) {
  const updates = updatesOf(type);
  const id = (index: number) => `R${index}`;
  const record = (properties: Bag) => ({
    physicalId: 'p',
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
  const missed: string[] = [];
  let sent = 0;
  for (const [i, { property, before, after }] of updates.entries()) {
    const change = changes.get(id(i));
    if (change?.changeType !== 'UPDATE' || !change.propertyChanges?.length) continue;
    if (change.propertyChanges.some((pc) => pc.requiresReplacement) || planned.has(id(i))) continue;
    sent++;
    const { properties, context } = prepareRemovalForUpdate(
      provider as ResourceProvider,
      type,
      structuredClone(after),
      structuredClone(before)
    );
    let reached = false;
    let settled = false;
    let refused = false;
    awsCalled.run(
      () => (reached = true),
      () => {
        provider
          .update(id(i), 'p', type, properties, structuredClone(before), {
            maskSecrets: (text: string) => text,
            ...context,
          })
          .then(
            () => (settled = true),
            (error: unknown) => {
              settled = true;
              refused = !reached && error instanceof ResourceUpdateNotSupportedError;
            }
          );
      }
    );
    // A provider may pace its first call with a timer.
    for (let wait = 0; !reached && !settled; wait = 60_000) await vi.advanceTimersByTimeAsync(wait);
    if (refused) missed.push(`${type}#${property}`);
  }
  return { missed: [...new Set(missed)], updates: updates.length, sent };
}

const providerOf = (type: string) => realAws.getProviderFor({ resourceType: type }).provider;

describe('every top-level property (go-to-k/cdkd#9117)', () => {
  it('is refused at the plan or not at all', { timeout: 60_000 }, async () => {
    const missed: string[] = [];
    let updates = 0;
    let sent = 0;
    for (const type of TYPES) {
      const result = await unplanned(type, providerOf(type));
      missed.push(...result.missed);
      updates += result.updates;
      sent += result.sent;
    }
    expect(TYPES.length).toBeGreaterThan(140);
    expect(updates).toBeGreaterThan(20_000);
    expect(sent).toBeGreaterThan(15_000);
    expect(missed.sort(), 'Add a row to refused-in-place-update-rows.ts.').toEqual(
      Object.keys(EXCEPTIONS).sort()
    );
  });

  it('catches a property added to an existing guard', async () => {
    const type = 'AWS::EC2::NatGateway';
    const provider = providerOf(type);
    const guarded = Object.create(provider) as ResourceProvider;
    guarded.update = async (logicalId, physicalId, resourceType, properties, previous, context) => {
      const key = 'MaxDrainDurationSeconds';
      if (JSON.stringify(properties[key]) !== JSON.stringify(previous[key])) {
        throw new ResourceUpdateNotSupportedError(resourceType, logicalId, key);
      }
      return provider.update(logicalId, physicalId, resourceType, properties, previous, context);
    };
    expect((await unplanned(type, provider)).missed).toEqual([]);
    expect((await unplanned(type, guarded)).missed).toEqual([`${type}#MaxDrainDurationSeconds`]);
  });
});
