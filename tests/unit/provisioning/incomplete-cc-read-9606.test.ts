import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

// go-to-k/cdkd#9606: Cloud Control answers a read with the identifier alone while the service
// modifies the resource. No reader may take that for properties AWS removed.

const send = vi.hoisted(() => vi.fn());
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: { send, config: { region: () => Promise.resolve('us-east-1') } },
    cloudFormation: { send: vi.fn(() => Promise.reject(new Error('not in this test'))) },
  }),
}));

import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import {
  keysMissingFromIncompleteRead,
  type IncompleteReadEvidence,
} from '../../../src/provisioning/incomplete-cc-read.js';
import {
  noteLiveReadEvidence,
  updateLiveModelOf,
} from '../../../src/provisioning/cloud-control/update-live-read.js';
import { confirmDeleteNotFound } from '../../../src/provisioning/cloud-control/delete-false-not-found.js';
import { TOP_LEVEL_REQUIRED } from '../../../src/provisioning/top-level-required.generated.js';
import { WRITE_ONLY_PATHS_SNAPSHOT } from '../../../src/provisioning/write-only-snapshot.generated.js';
import { PRIMARY_IDENTIFIER_SNAPSHOT } from '../../../src/provisioning/primary-identifier-snapshot.generated.js';
import {
  CC_NEVER_READ_PROPERTIES,
  NEVER_READ_PROPERTIES,
} from '../../../src/provisioning/never-read-properties.js';
import { buildReadCurrentStateContext } from '../../../src/deployment/read-current-state-context.js';
import { settleUnsettledPrevious } from '../../../src/deployment/unsettled-convergence.js';
import { readReaderForFreshNoEchoCeiling } from '../../../src/deployment/deploy-engine/masking.js';
import { ObservedCapture } from '../../../src/deployment/deploy-engine/observed-capture.js';
import { updateCaptureContext } from '../../../src/deployment/deploy-engine/update-in-place/capture-context.js';
import { earlierValuesOfRefusedRemovals } from '../../../src/deployment/rollback-executor/replay-earlier-values.js';
import { substituteMarkedNoEchoLeaves } from '../../../src/deployment/rollback-executor/replay-noecho.js';
import { confirmedUpdate } from '../../../src/provisioning/cloud-control/late-apply-settle.js';
import {
  keepLiveCcRemovals,
  readOnlyProofReadback,
} from '../../../src/deployment/rollback-executor/replay-cc-removal-keep.js';
import { IncompleteReadError, type ReadCurrentStateContext } from '../../../src/types/resource.js';
import type { ResourceState, StackState } from '../../../src/types/state.js';

const RG = 'AWS::ElastiCache::ReplicationGroup';
const ID_ONLY = { ReplicationGroupId: 'rg-1' };
const DECLARED = { ReplicationGroupDescription: 'd', Port: 6379 };
const FULL = { ...ID_ONLY, ...DECLARED, ClusterMode: 'disabled' };
const DESCRIPTION = ['ReplicationGroupDescription'];

const answer = (model: Record<string, unknown>): void => {
  send.mockResolvedValue({ ResourceDescription: { Properties: JSON.stringify(model) } });
};
const read = (context?: ReadCurrentStateContext, properties: Record<string, unknown> = DECLARED) =>
  new CloudControlProvider().readCurrentState('rg-1', 'Cache', RG, properties, context);

beforeEach(() => send.mockReset());

const resource = (resourceType: string) => ({ logicalId: 'R', physicalId: 'p', resourceType });

describe('which reads are incomplete', () => {
  const ECS = 'AWS::ECS::ClusterCapacityProviderAssociations';
  const ECR = 'AWS::ECR::SigningConfiguration';
  const RULE = 'AWS::Config::ConfigRule';
  const cluster = { Cluster: 'c' };
  const strategy = { DefaultCapacityProviderStrategy: [{ CapacityProvider: 'FARGATE' }] };
  const providers = { ...strategy, CapacityProviders: ['FARGATE'] };
  const registry = { RegistryId: '1' };
  const rules = { Rules: [{ SigningProfileArn: 'a' }] };
  const named = { ConfigRuleName: 'r' };
  const custom = { Source: { Owner: 'CUSTOM_POLICY', CustomPolicyDetails: { PolicyRuntime: 'g' } } };
  const secretOnly = { Source: { CustomPolicyDetails: { PolicyText: 't' } } };
  const partial = { ...ID_ONLY, Port: 1 };
  const LIST = ['DefaultCapacityProviderStrategy'];

  // [what the record holds, type, baseline, recorded properties, AWS's answer, what is missing]
  type Bag = Record<string, unknown>;
  it.each<[string, string, Bag | undefined, Bag, Bag, string[]]>([
    // No baseline: an identifier alone is incomplete where the template sets a required property.
    ['no baseline, scalars', RG, undefined, DECLARED, ID_ONLY, DESCRIPTION],
    ['no baseline, scalars, an empty answer', RG, undefined, DECLARED, {}, DESCRIPTION],
    ['no baseline, scalars, a partial answer', RG, undefined, DECLARED, partial, []],
    ['no baseline, lists', ECS, undefined, { ...cluster, ...providers }, cluster, LIST],
    ['no baseline, lists the template empties', ECS, undefined, { ...cluster, DefaultCapacityProviderStrategy: [] }, cluster, []],
    ['no baseline, nothing recorded', RG, undefined, {}, ID_ONLY, []],
    // A hollow baseline: the recorded properties decide.
    ['hollow, scalars', RG, ID_ONLY, DECLARED, ID_ONLY, DESCRIPTION],
    ['hollow, scalars, a partial answer', RG, ID_ONLY, DECLARED, partial, []],
    ['hollow, lists', ECS, cluster, { ...cluster, ...providers }, cluster, []],
    ['hollow, a whole answer', RG, ID_ONLY, DECLARED, FULL, []],
    // A baseline with scalars.
    ['full, scalars', RG, FULL, DECLARED, ID_ONLY, DESCRIPTION],
    ['full, scalars, a partial answer', RG, FULL, DECLARED, partial, DESCRIPTION],
    ['full, scalars, a whole answer without the rest', RG, FULL, DECLARED, { ...ID_ONLY, ...DECLARED }, []],
    ['full but for the required key', RG, partial, DECLARED, ID_ONLY, DESCRIPTION],
    // Lists alone missing were emptied by someone: drift.
    ['full, lists', ECS, { ...cluster, ...providers }, { ...cluster, ...providers }, cluster, []],
    ['full, lists, one of them left', ECS, { ...cluster, ...providers }, providers, { ...cluster, CapacityProviders: ['FARGATE'] }, []],
    ['full, signing rules', ECR, { ...registry, ...rules }, rules, registry, []],
    ['full, lists beside a scalar the read never returned', ECS, { ...cluster, ...providers }, { ...providers, Extra: 'x' }, cluster, []],
    // A parent excluded only by a nested write-only path.
    ['a nested write-only member, in the baseline', RULE, { ...named, ...custom }, custom, named, ['Source']],
    ['a nested write-only member, no baseline', RULE, undefined, custom, named, ['Source']],
    ['nothing but a write-only member', RULE, undefined, secretOnly, named, []],
  ])('%s', async (_name, type, baseline, properties, model, missing) => {
    expect(
      await keysMissingFromIncompleteRead(resource(type), model, { baseline, baselineFromCloudControl: true, properties })
    ).toEqual(missing);
  });

  it('judges a partial answer only by a baseline Cloud Control made', async () => {
    const of = (baselineFromCloudControl: boolean) =>
      keysMissingFromIncompleteRead(resource(RG), partial, { baseline: FULL, baselineFromCloudControl });
    expect(await of(true)).toEqual(DESCRIPTION);
    expect(await of(false)).toEqual([]);
  });

  it('a key a failed call left out is not missing', async () => {
    const evidence = { baseline: FULL, baselineFromCloudControl: true, unreadKeys: DESCRIPTION };
    expect(await keysMissingFromIncompleteRead(resource(RG), ID_ONLY, evidence)).toEqual([]);
  });

  it('every registry type: its identifier alone is incomplete exactly when it has another required, readable property', async () => {
    let incomplete = 0;
    const wrong: string[] = [];
    for (const [type, required] of TOP_LEVEL_REQUIRED) {
      const pointers = PRIMARY_IDENTIFIER_SNAPSHOT.get(type);
      if (pointers === undefined) continue;
      const ids = pointers.map((p) => p.split('/')[2]!);
      const model = Object.fromEntries(ids.map((id) => [id, 'x']));
      const baseline = { ...model, ...Object.fromEntries(required.map((key) => [key, 'x'])) };
      const writeOnly = new Set(
        (WRITE_ONLY_PATHS_SNAPSHOT.get(type) ?? []).flatMap((path) => (path.length === 1 ? path : []))
      );
      const neverRead = [
        ...(NEVER_READ_PROPERTIES[type] ?? []),
        ...(CC_NEVER_READ_PROPERTIES[type]?.keys ?? []),
      ];
      const expected = required.filter(
        (key) => !ids.includes(key) && !writeOnly.has(key) && !neverRead.includes(key)
      );
      const evidence = { baseline, baselineFromCloudControl: true };
      const got = await keysMissingFromIncompleteRead(resource(type), model, evidence);
      const whole = await keysMissingFromIncompleteRead(resource(type), baseline, evidence);
      if (expected.length > 0) incomplete++;
      if (JSON.stringify(got) !== JSON.stringify(expected) || whole.length > 0) wrong.push(type);
    }
    expect(wrong).toEqual([]);
    expect(incomplete).toBeGreaterThan(500);
  });
});

describe('CloudControlProvider.readCurrentState', () => {
  const recorded = (record: Partial<ResourceState>): ReadCurrentStateContext =>
    buildReadCurrentStateContext(
      { resources: { Cache: { resourceType: RG, physicalId: 'rg-1', provisionedBy: 'cc-api', ...record } } } as unknown as StackState,
      'Cache'
    );

  const afterUpdate = (from: 'cc-api' | 'sdk', to: 'cc-api' | 'sdk'): ReadCurrentStateContext =>
    updateCaptureContext(
      { physicalId: 'rg-1', resourceType: RG, provisionedBy: from, properties: DECLARED, observedProperties: FULL } as ResourceState,
      { physicalId: 'rg-1', provisionedBy: to }
    );

  it.each<[string, ReadCurrentStateContext, boolean]>([
    ['drift', recorded({ properties: DECLARED, observedProperties: FULL }), true],
    ['drift of a baseline the SDK route read', recorded({ provisionedBy: 'sdk', observedProperties: FULL }), false],
    ['the capture after an update', afterUpdate('cc-api', 'cc-api'), true],
    ['the capture after an update that changed the route', afterUpdate('sdk', 'cc-api'), false],
    ['the capture after an update that left Cloud Control', afterUpdate('cc-api', 'sdk'), false],
  ])('%s: a partial answer', async (_name, context, refused) => {
    const partial = { ...ID_ONLY, Port: 6379 };
    answer(partial);
    if (refused) await expect(read(context)).rejects.toThrow(IncompleteReadError);
    else expect(await read(context)).toEqual(partial);
  });

  it.each<[string, ReadCurrentStateContext]>([
    ['drift and refresh-observed, with a baseline', recorded({ properties: DECLARED, observedProperties: FULL })],
    ['drift with no baseline', recorded({ properties: DECLARED })],
    ['the capture after a create', { afterOwnWrite: true }],
    ['the capture after an update', afterUpdate('cc-api', 'cc-api')],
    ['the capture after an update that changed the route', afterUpdate('sdk', 'cc-api')],
    ['the auto-refresh of a record without a baseline', { siblings: {} }],
    ['drift with omitted keys learned from such a read', recorded({ properties: DECLARED, observedProperties: FULL, ccReadModelOmittedKeys: DESCRIPTION })],
    ['a hollow baseline with omitted keys learned from it', recorded({ properties: DECLARED, observedProperties: ID_ONLY, ccReadModelOmittedKeys: DESCRIPTION })],
  ])('%s: throws on the identifier alone', async (_name, context) => {
    answer(ID_ONLY);
    const error = await read(context).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(IncompleteReadError);
    expect((error as IncompleteReadError).missingKeys).toEqual(DESCRIPTION);
    answer(FULL);
    expect(await read(context)).toEqual(FULL);
  });

  it('answers an existence check, which passes no context', async () => {
    answer(ID_ONLY);
    expect(await read()).toEqual(ID_ONLY);
  });
});

describe('the other readers of a Cloud Control model', () => {
  const ids = { logicalId: 'Cache', physicalId: 'rg-1', resourceType: RG };
  const log = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never;

  it('the read before an update has no model, and refuses where the update needs one', async () => {
    answer(ID_ONLY);
    noteLiveReadEvidence(log, { logicalId: 'Cache', properties: DECLARED });
    const live = updateLiveModelOf(new CloudControlProvider(), ids, log);
    expect(await live.read()).toBeUndefined();
    await expect(live.readRequired('test it', true)).rejects.toThrow(
      /identifier without ReplicationGroupDescription.*nothing was sent/
    );
    answer(FULL);
    live.invalidate();
    expect(await live.read()).toEqual(FULL);
  });

  it('a delete answered NotFound still sees the resource', async () => {
    answer(ID_ONLY);
    const provider = new CloudControlProvider();
    provider.sleep = () => Promise.resolve();
    expect(
      await confirmDeleteNotFound.call(provider, RG, 'Cache', 'rg-1', 0, undefined, undefined)
    ).toBe('resend');
  });

  it('an unsettled property is not settled from it', async () => {
    answer(ID_ONLY);
    await expect(
      settleUnsettledPrevious({
        ...ids,
        provider: new CloudControlProvider(),
        recordedProperties: DECLARED,
        names: new Set(['Port']),
        previous: { ...DECLARED },
      })
    ).rejects.toThrow(/could not be read to converge it/);
  });

  it('a NoEcho replacement check has no readback', async () => {
    answer(ID_ONLY);
    const provider = new CloudControlProvider();
    const got = await readReaderForFreshNoEchoCeiling(
      {
        providerRegistry: { getProviderFor: () => ({ provider, provisionedBy: 'cc-api' }) },
        logger: log,
        noEchoCeilingReadbackTimeoutMs: () => 5000,
      } as never,
      'Cache',
      { resourceType: RG, physicalId: 'rg-1', provisionedBy: 'cc-api', properties: DECLARED } as ResourceState,
      new Map()
    );
    expect(got).toEqual({ failure: 'read-failed' });
  });

  it('a rollback proves no removal from it', async () => {
    answer(ID_ONLY);
    const restored = { physicalId: 'rg-1', resourceType: RG, provisionedBy: 'cc-api', properties: DECLARED, observedProperties: FULL };
    await expect(
      readOnlyProofReadback(new CloudControlProvider(), ids, 'rg-1', restored as ResourceState, ['Port'])
    ).rejects.toThrow(/the read is incomplete/);
  });

  const cache = (over: Partial<ResourceState> = {}): ResourceState =>
    ({ physicalId: 'rg-1', resourceType: RG, provisionedBy: 'cc-api', properties: DECLARED, observedProperties: FULL, ...over }) as ResourceState;

  // The failed deploy added FilterExpression, whose removal X-Ray refuses.
  const GROUP = 'AWS::XRay::Group';
  const group = { GroupName: 'g' };
  const sent = { ...group, FilterExpression: 'sent' };
  const held = (over: Partial<ResourceState> = {}): ResourceState =>
    cache({ physicalId: 'arn', resourceType: GROUP, properties: group, observedProperties: { GroupARN: 'arn', ...group }, ...over });

  it.each([
    ['the identifier alone', { GroupARN: 'arn' }],
    ['a partial answer', { GroupARN: 'arn', FilterExpression: 'sent' }],
  ])('a rollback keeps no live value from %s, and says so', async (_name, model) => {
    const warn = vi.fn();
    const restored = held();
    const keep = () =>
      keepLiveCcRemovals(
        new CloudControlProvider(),
        { logicalId: 'Group', resourceType: GROUP, revertVia: 'cc-api' },
        'arn',
        restored,
        { removedFrom: sent, warn }
      );
    answer(model);
    expect(await keep()).toBe(restored);
    expect(warn.mock.calls.flat().join()).toContain('The resource could not be read back');
    answer({ GroupARN: 'arn', ...sent });
    expect((await keep()).properties).toEqual(sent);
  });

  it.each([
    ['cc-api', 0],
    ['sdk', 1],
  ] as const)('a rollback proves no earlier value from a partial answer (record of %s: %i)', async (route, size) => {
    answer({ GroupARN: 'arn', FilterExpression: 'sent' });
    const observedProperties = { GroupARN: 'arn', ...group, FilterExpression: 'before' };
    const found = await earlierValuesOfRefusedRemovals({
      provider: new CloudControlProvider(),
      logicalId: 'Group',
      resourceType: GROUP,
      restored: held({ observedProperties }),
      current: held({ observedProperties, provisionedBy: route }),
      removedFrom: sent,
      revertVia: 'cc-api',
    });
    expect(found.size).toBe(size);
  });

  it('a rollback takes no NoEcho value from it', async () => {
    answer({ ...ID_ONLY, Port: 1, SnapshotWindow: 'live' });
    const record = cache({
      properties: { ...DECLARED, SnapshotWindow: '***' },
      noEchoLeaves: [['SnapshotWindow']],
    });
    const run = () =>
      substituteMarkedNoEchoLeaves({
        desired: { ...record.properties },
        baseline: record,
        live: record,
        logicalId: 'Cache',
        ctx: {
          region: 'us-east-1',
          providerRegistry: { getProviderFor: () => ({ provider: new CloudControlProvider() }) },
        } as never,
        secrets: new Map(),
        routedVia: ['cc-api'],
        stackName: 'App',
      });
    await expect(run()).rejects.toThrow();
    answer({ ...FULL, SnapshotWindow: 'live' });
    await expect(run()).resolves.toBeDefined();
  });

  it('a deploy-start refresh is held to the baseline only an earlier version of the state holds', async () => {
    const capture = new ObservedCapture({
      logger: log,
      options: { captureObservedState: true, dryRun: false },
      resolver: {} as never,
      providerRegistry: { getProviderFor: () => ({ provider: new CloudControlProvider(), provisionedBy: 'cc-api' }) } as never,
      printingSecretsFor: () => undefined,
      fingerprintNoEchoValues: () => undefined,
      provenanceCapture: () => ({ drainProvenanceCaptures: async () => 0 }) as never,
      usedSecret: () => false,
    });
    const { observedProperties: _none, ...bare } = cache({ attributes: {}, dependencies: [] });
    const now = { ...bare, observedCaptureMissed: true } as ResourceState;
    const resources = { Cache: now };
    answer({ ...ID_ONLY, Port: 1 });
    capture.kickOffAutoRefreshObservedProperties(
      resources,
      { stackInstanceId: 'i', lastModified: 1, outputs: {} } as never,
      undefined,
      () =>
        (async function* () {
          yield { stackInstanceId: 'i', resources: { Cache: cache({ attributes: {}, dependencies: [] }) } };
        })(),
      { Resources: {} } as never
    );
    await capture.drainObservedCaptures(resources, {});
    expect(now.observedProperties).toBeUndefined();
    expect(now.observedCaptureMissed).toBe(true);
  });

  describe('the confirmation of an update', () => {
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    const confirm = async (model: Record<string, unknown>, desired: Record<string, unknown>) => {
      const run = vi.fn(async () => ({ physicalId: 'rg-1', wasReplaced: false, leftUnsettled: ['UserGroupIds'] }));
      const result = await confirmedUpdate(
        {
          readCcResourceModel: async () => model,
          sleep: async (ms) => void vi.setSystemTime(Date.now() + ms),
        },
        {
          ...ids,
          desired,
          previous: { ...DECLARED, UserGroupIds: ['g'] },
          context: { unsettledProperties: new Set(['UserGroupIds']), observedBeforeUpdate: FULL } as never,
          log,
        },
        run
      );
      return { left: result.leftUnsettled, sends: run.mock.calls.length };
    };

    it('takes no removal as applied from it', async () => {
      expect(await confirm(ID_ONLY, DECLARED)).toEqual({ left: ['UserGroupIds'], sends: 1 });
      expect(await confirm({ ...ID_ONLY, Port: 1 }, DECLARED)).toEqual({ left: ['UserGroupIds'], sends: 1 });
      expect(await confirm(FULL, DECLARED)).toEqual({ left: undefined, sends: 1 });
    });

    it('sends nothing again because of it', async () => {
      const got = await confirm(ID_ONLY, { ...DECLARED, UserGroupIds: ['h'] });
      expect(got).toEqual({ left: ['UserGroupIds'], sends: 1 });
    });
  });
});
