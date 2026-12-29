/**
 * go-to-k/cdkd#9658, with #9634: a deploy or a rollback that changes one tag of an Auto Scaling group
 * keeps a flag switched by hand on another tag as drift, beside a secret too, which is never stored.
 */
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

vi.mock('../../../src/utils/logger.js', () => {
  const logger = { setLevel: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: () => logger };
  return { getLogger: () => logger };
});
const PLAIN = vi.hoisted(() => 'plain-secret-value');
const aws = vi.hoisted(() => ({
  config: { region: () => Promise.resolve('us-east-1') },
  sm: async (): Promise<unknown> => ({
    SecretString: JSON.stringify({ long: 'plain-secret-value' }),
    VersionId: '11111111-2222-3333-4444-555555555555',
  }),
}));
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    sts: { send: vi.fn().mockResolvedValue({ Account: '123456789012' }) },
    secretsManager: { send: aws.sm, config: aws.config },
  }),
}));
vi.mock('@aws-sdk/client-secrets-manager', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  SecretsManagerClient: class {
    config = aws.config;
    send = aws.sm;
    destroy(): void {}
  },
}));
const denied = vi.hoisted(
  () =>
    class {
      send = () => Promise.reject(Object.assign(new Error('no'), { name: 'AccessDeniedException' }));
      destroy(): void {}
    }
);
vi.mock('@aws-sdk/client-cloudformation', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  CloudFormationClient: denied,
}));
vi.mock('@aws-sdk/client-kms', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  KMSClient: denied,
}));
const autoScaling = vi.hoisted(() => ({ send: vi.fn() }));
vi.mock('@aws-sdk/client-auto-scaling', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  AutoScalingClient: vi.fn(() => ({ ...autoScaling, config: aws.config })),
}));

import { reconcileImportedProperties } from '../../../src/cli/commands/import/pending-changes.js';
import { computeDriftChanges } from '../../../src/cli/commands/drift/compare-changes.js';
import { replayRollback, type RollbackExecutorContext } from '../../../src/deployment/rollback-executor.js';
import { clearRecordedSecretExpressions } from '../../../src/deployment/secret-redaction.js';
import { JsonPatchGenerator } from '../../../src/provisioning/json-patch-generator.js';
import { ASGProvider } from '../../../src/provisioning/providers/asg-provider.js';
import { sentUnshownKeysOf } from '../../../src/state/sent-unshown-keys.js';
import type { ResourceState, StackState } from '../../../src/types/state.js';
import { deployOnce, SECRET, type Bag } from './_held-reference-harness.js';

const TYPE = 'AWS::AutoScaling::AutoScalingGroup';
interface Tag extends Bag {
  Key: string;
  Value: string;
  PropagateAtLaunch: boolean;
}
const tag = (Key: string, Value: string, PropagateAtLaunch = true): Tag => ({ Key, Value, PropagateAtLaunch });
const tagsOf = (value: unknown): Record<string, unknown> =>
  Object.fromEntries((value as Tag[]).map((one) => [one.Key, [one.Value, one.PropagateAtLaunch]]));

let live: Tag[];
/** The real provider, but for the create. */
const provider = Object.create(new ASGProvider(), {
  create: {
    value: async (_id: string, _type: string, props: Bag) => {
      live = structuredClone(props['Tags'] as Tag[]);
      return { physicalId: 'asg', attributes: {} };
    },
  },
}) as ASGProvider;

beforeEach(() => {
  live = [];
  autoScaling.send.mockImplementation(async (command: { constructor: { name: string }; input: Bag }) => {
    const sent = (command.input['Tags'] ?? []) as Tag[];
    switch (command.constructor.name) {
      case 'DescribeAutoScalingGroupsCommand':
        return {
          AutoScalingGroups: [
            { AutoScalingGroupName: 'asg', MinSize: 0, MaxSize: 0, DesiredCapacity: 0, Tags: structuredClone(live) },
          ],
        };
      case 'CreateOrUpdateTagsCommand':
        for (const one of sent) {
          live = [...live.filter(({ Key }) => Key !== one.Key), tag(one.Key, one.Value, one.PropagateAtLaunch)];
        }
        return {};
      case 'DeleteTagsCommand':
        live = live.filter(({ Key }) => !sent.some((one) => one.Key === Key));
        return {};
      default:
        return {};
    }
  });
});

async function deploy(color: string, third: string, from?: StackState): Promise<StackState> {
  clearRecordedSecretExpressions();
  const Tags = [tag('color', color), tag('team', 'core'), tag('third', third)];
  const run = await deployOnce({
    template: {
      Resources: { Queue: { Type: TYPE, Properties: { MinSize: '0', MaxSize: '0', Tags } } },
    },
    ...(from !== undefined && { resources: from.resources, outputs: from.outputs }),
    options: { captureObservedState: true },
    provider: provider as never,
  });
  expect(run.thrown).toBeUndefined();
  expect(JSON.stringify([run.saved, run.journal])).not.toContain(PLAIN);
  return run.after;
}

async function rollBack(previousState: ResourceState, state: { Queue: ResourceState }): Promise<void> {
  const { properties } = state.Queue;
  const op = { logicalId: 'Queue', changeType: 'UPDATE', resourceType: TYPE, physicalId: 'asg', previousState };
  const result = await replayRollback(
    [{ ...op, properties, oldResourceRetained: false }] as never, state, 's',
    {
      region: 'us-east-1',
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      providerRegistry: { getProviderFor: () => ({ provider, provisionedBy: 'sdk' }) },
      recordEvent: () => {},
    } as unknown as RollbackExecutorContext,
    {}
  );
  expect(result.failures).toBe(0);
}

describe.each([
  ['beside plain tags', 'x', 'x'],
  ['beside a secret', SECRET, PLAIN],
])('%s', (_name, third, held) => {
  it.each([
    ['this cdkd', (tags: Bag[]) => tags],
    ['an older cdkd', (tags: Bag[]) => tags.map(({ Key, Value }) => ({ Key, Value }))],
  ])('a switched flag stays drift over a deploy and a rollback, from a baseline of %s', async (_from, stored) => {
    const first = await deploy('red', third);
    const start = first.resources['Queue']!;
    start.observedProperties!['Tags'] = stored(start.observedProperties!['Tags'] as Bag[]);
    live = live.map((one) => (one.Key === 'team' ? tag('team', 'core', false) : one));

    const isDrift = async (record: ResourceState): Promise<void> => {
      const paths = async (tags: Tag[]) =>
        (
          await computeDriftChanges({
            ...{ resource: record, logicalId: 'Queue', provider },
            comparisonBaseline: record.observedProperties!,
            aws: { ...record.observedProperties, Tags: tags.map((one) => ({ ...one, Value: one.Value.replace(held, third) })) },
            resolvePrincipalUniqueId: async () => undefined,
          })
        ).map(({ path }) => path);
      expect(await paths(live)).not.toEqual([]);
      expect(await paths(live.map((one) => ({ ...one, PropagateAtLaunch: true })))).toEqual([]);
      expect([...sentUnshownKeysOf(record), ...(record.unsettledProperties ?? [])]).toEqual([]);
    };

    const record = (await deploy('blue', third, first)).resources['Queue']!;
    expect(tagsOf(live)).toEqual({ color: ['blue', true], team: ['core', false], third: [held, true] });
    await isDrift(record);

    const state = { Queue: record };
    await rollBack(start, state);
    expect(tagsOf(live)).toEqual({ color: ['red', true], team: ['core', false], third: [held, true] });
    await isDrift(state.Queue);
    expect(JSON.stringify(state)).not.toContain(PLAIN);
  });
});

it('the deploy after an import that recorded a switched flag sends the template one', async () => {
  const first = await deploy('red', 'x');
  live = live.map((one) => (one.Key === 'team' ? tag('team', 'core', false) : one));
  const resource = first.resources['Queue']!;
  const imported = await reconcileImportedProperties({
    ...{ logicalId: 'Queue', resource, provider },
    observed: { ...resource.observedProperties, Tags: structuredClone(live) },
  });
  expect(imported.recorded).toEqual(['Tags']);
  // Cloud Control sends the patch between the two.
  const patch = new JsonPatchGenerator().generatePatch(imported.properties, resource.properties!);
  expect(patch).toEqual([expect.objectContaining({ path: expect.stringMatching(/^\/Tags/) })]);

  resource.properties = imported.properties;
  await deploy('red', 'x', first);
  expect(tagsOf(live)).toEqual({ color: ['red', true], team: ['core', true], third: ['x', true] });
});
