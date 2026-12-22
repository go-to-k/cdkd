/**
 * go-to-k/cdkd#7088: a replaced resource whose NEW copy carries the old
 * copy's physical id, while naming another resource (a stage moved to another
 * API: both are `prod`), is not "held" by the new record. When the old copy's
 * delete failed, the save dropped its superseded entry as held, and the old
 * stage was left in AWS untracked, although the warning said it was kept.
 */

import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { executeDeployment } from '../../../src/deployment/deploy-engine/execute.js';
import {
  addSuperseded,
  isSupersededHeldBySameType,
  namesSameResource,
  sameSupersededEntry,
  supersededAfterRollback,
  supersededHolderOf,
  supersededResourcesOf,
} from '../../../src/deployment/superseded-resources.js';
import { segmentCleanupOptions } from '../../../src/deployment/rollback-executor/replay-moved-id-cleanup.js';
import { deferredDeleteStillPending } from '../../../src/deployment/rollback-executor/replay-reverse-replacement.js';
import type { CloudFormationTemplate, ResourceProvider } from '../../../src/types/resource.js';
import type {
  ResourceChange,
  ResourceState,
  StackState,
  SupersededResourceRecord,
} from '../../../src/types/state.js';

const printed = vi.hoisted(() => ({ info: [] as string[], warn: [] as string[] }));
vi.mock('../../../src/utils/logger.js', async () => {
  const sink = (level: 'info' | 'warn') =>
    vi.fn((message: unknown) => {
      printed[level].push(String(message));
    });
  const fns = {
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: sink('info'),
    warn: sink('warn'),
    error: vi.fn(),
    child: () => fns,
  };
  return { getLogger: () => fns };
});

vi.mock('../../../src/deployment/intrinsic-function-resolver.js', () => ({
  IntrinsicFunctionResolver: vi.fn(() => ({
    getPhysicalIdFallbackCount: vi.fn().mockReturnValue(0),
    resetPhysicalIdFallbackCount: vi.fn(),
    resolve: vi.fn().mockImplementation((value: unknown) => Promise.resolve(value)),
    resolveParameters: vi.fn().mockReturnValue({}),
    evaluateConditions: vi.fn().mockResolvedValue({}),
  })),
}));

vi.mock('../../../src/deployment/resource-deadline.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/deployment/resource-deadline.js')>()),
  withResourceDeadline: vi.fn(async (operation: () => Promise<unknown>) => operation()),
}));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({}),
  setAwsClients: vi.fn(),
  AwsClients: vi.fn(),
}));

vi.mock('../../../src/utils/live-renderer.js', () => ({
  getLiveRenderer: () => ({
    start: vi.fn(),
    stop: vi.fn(),
    addTask: vi.fn(),
    removeTask: vi.fn(),
    updateTaskLabel: vi.fn(),
    printAbove: (write: () => void) => write(),
  }),
}));

const STAGE = 'AWS::ApiGateway::Stage';
const INGRESS = 'AWS::EC2::SecurityGroupIngress';

function record(
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  attributes: Record<string, unknown> = {}
): ResourceState {
  return { physicalId, resourceType, properties, attributes, dependencies: [] };
}

const kept = (logicalId: string, state: ResourceState): SupersededResourceRecord => ({
  logicalId,
  supersededAt: 1,
  state,
});

describe('a stage moved to another API whose old copy cannot be deleted stays recorded (#7088)', () => {
  let provider: ResourceProvider;
  let saved: StackState[];

  beforeEach(() => {
    vi.clearAllMocks();
    printed.info.length = 0;
    printed.warn.length = 0;
    saved = [];
    provider = {
      create: vi.fn(async () => ({ physicalId: 'prod', attributes: {} })),
      update: vi.fn(),
      // The old stage on api-a: a base path mapping still uses it.
      delete: vi.fn(async (_logicalId: string, _physicalId: string, _type: string, props) => {
        if ((props as { RestApiId?: string }).RestApiId === 'api-a') {
          const error = new Error('Deleting stage prod failed. Please remove all base path mappings');
          error.name = 'BadRequestException';
          throw error;
        }
        return undefined;
      }),
      getAttribute: vi.fn(),
      disableOuterRetry: true,
    } as unknown as ResourceProvider;
  });

  function makeEngine(): DeployEngine {
    const registry = {
      getProvider: vi.fn().mockReturnValue(provider),
      getProviderFor: vi.fn().mockReturnValue({ provider, provisionedBy: 'sdk' as const }),
      getRegisteredTypes: vi.fn().mockReturnValue([]),
      validateResourceTypes: vi.fn(),
      validateResourceProperties: vi.fn(),
      ccRouteUnavailableReason: vi.fn().mockReturnValue(undefined),
    };
    return new DeployEngine(
      {
        getState: vi.fn(),
        saveState: vi.fn(async (_stack: string, _region: string, state: StackState) => {
          saved.push(structuredClone(state));
          return 'etag';
        }),
        loadRollbackJournal: vi.fn().mockResolvedValue(null),
        purgeRollbackJournalVersions: vi.fn().mockResolvedValue(undefined),
        rollbackJournalReadAbsent: vi.fn().mockReturnValue(false),
        warmConnections: vi.fn().mockResolvedValue(undefined),
      } as unknown as never,
      {} as unknown as never,
      { getDirectDependencies: () => [] } as unknown as never,
      {} as unknown as never,
      registry as unknown as never,
      { concurrency: 4 } as never,
      'us-east-1'
    );
  }

  it('keeps the old stage in supersededResources when its delete fails', async () => {
    const template = {
      Resources: {
        Stage: { Type: STAGE, Properties: { RestApiId: 'api-b', StageName: 'prod' } },
      },
    } as unknown as CloudFormationTemplate;
    const state = {
      version: 13,
      stackName: 'MyStack',
      region: 'us-east-1',
      resources: { Stage: record('prod', STAGE, { RestApiId: 'api-a', StageName: 'prod' }) },
      outputs: {},
      lastModified: 0,
    } as unknown as StackState;
    const changes = new Map<string, ResourceChange>([
      [
        'Stage',
        {
          logicalId: 'Stage',
          changeType: 'UPDATE',
          resourceType: STAGE,
          currentProperties: { RestApiId: 'api-a', StageName: 'prod' },
          desiredProperties: { RestApiId: 'api-b', StageName: 'prod' },
          propertyChanges: [
            { path: 'RestApiId', oldValue: 'api-a', newValue: 'api-b', requiresReplacement: true },
          ],
        } as unknown as ResourceChange,
      ],
    ]);
    const engine = makeEngine();

    const result = await executeDeployment(
      engine,
      template,
      state,
      changes,
      {} as never,
      [['Stage']],
      'MyStack',
      template,
      undefined,
      undefined,
      'etag-0'
    );
    const final = engine.withParentInfo(result.state);

    expect(final.resources['Stage']?.properties['RestApiId']).toBe('api-b');
    expect(
      supersededResourcesOf(final).map((e) => [e.logicalId, e.state.properties['RestApiId']])
    ).toEqual([['Stage', 'api-a']]);
    expect(saved.length).toBeGreaterThan(0);
    expect(supersededResourcesOf(saved.at(-1)).map((e) => e.state.properties['RestApiId'])).toEqual(
      ['api-a']
    );
  });
});

describe('namesSameResource and the holder checks (#7088)', () => {
  const stageOn = (api: string) => record('prod', STAGE, { RestApiId: api, StageName: 'prod' });

  it('a stage on another API is another resource under the same id', () => {
    expect(namesSameResource(stageOn('api-a'), stageOn('api-b'))).toBe(false);
    expect(namesSameResource(stageOn('api-a'), stageOn('api-a'))).toBe(true);
  });

  it('two ingress records of one source are one rule, whatever rule ids they recorded', () => {
    // AWS holds one rule per source; the old record's id may be dead.
    const rule = (id: string, cidr = '10.0.0.0/16') =>
      record(
        'sg-1|tcp|443|' + cidr,
        INGRESS,
        { GroupId: 'sg-1', IpProtocol: 'tcp', FromPort: 443, ToPort: 443, CidrIp: cidr },
        { Id: id }
      );
    expect(namesSameResource(rule('sgr-0aaa1111bbbb2222c'), rule('sgr-0ddd3333eeee4444f'))).toBe(
      true
    );
  });

  it('a type outside the hook keeps "same id, same type" as one resource', () => {
    const topic = (name: string) => record('arn:aws:sns:us-east-1:1:t', 'AWS::SNS::Topic', { TopicName: name });
    expect(namesSameResource(topic('a'), topic('b'))).toBe(true);
  });

  it('a new stage on another API neither holds the old one nor drops it', () => {
    const entry = kept('Stage', stageOn('api-a'));
    const resources = { Stage: stageOn('api-b') };
    expect(supersededHolderOf(entry, resources)).toBeUndefined();
    expect(isSupersededHeldBySameType(entry, resources)).toBe(false);
  });

  it('a stage on the same API still holds it (a rollback took it back)', () => {
    const entry = kept('Stage', stageOn('api-a'));
    const resources = { Stage: stageOn('api-a') };
    expect(supersededHolderOf(entry, resources)).toBe(resources.Stage);
    expect(isSupersededHeldBySameType(entry, resources)).toBe(true);
  });

  it('a record of another type under the id still holds it, unchanged', () => {
    const entry = kept('Stage', stageOn('api-a'));
    const other = record('prod', 'AWS::SSM::Parameter', { Name: 'prod' });
    expect(supersededHolderOf(entry, { Param: other })).toBe(other);
    expect(isSupersededHeldBySameType(entry, { Param: other })).toBe(false);
  });

  it("the entry's own row under another type is the other copy of a type change, no holder (#8674)", () => {
    // A role swapped for a user of the same name: the replacement created one
    // beside the other, so the row and the entry are two resources.
    const user = record('app-principal-01', 'AWS::IAM::User', { UserName: 'app-principal-01' });
    const role = record('app-principal-01', 'AWS::IAM::Role', { RoleName: 'app-principal-01' });
    expect(supersededHolderOf(kept('P', user), { P: role })).toBeUndefined();
    // Another row of that type still holds it, as before.
    expect(supersededHolderOf(kept('P', user), { P: role, Q: role })).toBe(role);
  });

  it('keeps two kept stages of one id on different APIs as two entries', () => {
    const host: Pick<StackState, 'supersededResources'> = {};
    addSuperseded(host, kept('Stage', stageOn('api-a')));
    addSuperseded(host, kept('Stage', stageOn('api-b')));
    expect(supersededResourcesOf(host).map((e) => e.state.properties['RestApiId'])).toEqual([
      'api-a',
      'api-b',
    ]);
    // The same stage re-recorded still replaces its entry.
    addSuperseded(host, kept('Stage', stageOn('api-a')));
    expect(supersededResourcesOf(host)).toHaveLength(2);
  });

  it("a rollback save keeps an own entry beside a pending one naming another stage", () => {
    const own = kept('Stage', stageOn('api-a'));
    const pending = kept('Stage', stageOn('api-b'));
    const after = supersededAfterRollback(
      { supersededResources: [own] },
      { supersededResources: [pending] },
      { Stage: stageOn('api-c') }
    );
    expect(supersededResourcesOf(after).map((e) => e.state.properties['RestApiId'])).toEqual([
      'api-a',
      'api-b',
    ]);
  });

  it('a rollback save drops an own entry the restored record holds, not one it does not', () => {
    const base = { supersededResources: [kept('Stage', stageOn('api-a'))] };
    expect(
      supersededResourcesOf(supersededAfterRollback(base, {}, { Stage: stageOn('api-b') }))
    ).toHaveLength(1);
    expect(supersededAfterRollback(base, {}, { Stage: stageOn('api-a') }).supersededResources).toBeUndefined();
    // go-to-k/cdkd#8842: for good. A later save of the same run, after the
    // record moved on, must not list it again.
    expect(supersededAfterRollback(base, {}, { Stage: stageOn('api-b') }).supersededResources).toBeUndefined();
  });

  it('two entries of one logical id on different APIs are two entries', () => {
    expect(sameSupersededEntry(kept('Stage', stageOn('api-a')), kept('Stage', stageOn('api-b')))).toBe(false);
    expect(sameSupersededEntry(kept('Stage', stageOn('api-a')), kept('Stage', stageOn('api-a')))).toBe(true);
    expect(sameSupersededEntry(kept('Stage', stageOn('api-a')), kept('Other', stageOn('api-a')))).toBe(false);
  });

  it("a rollback's settled moved id leaves the loaded state's entry of another stage alone", () => {
    const settled = kept('Stage', stageOn('api-a'));
    const host = { supersededResources: [settled] };
    const base = { supersededResources: [kept('Stage', stageOn('api-a')), kept('Stage', stageOn('api-b'))] };

    segmentCleanupOptions(false, host, base).onSupersededSettled(settled);

    expect(supersededResourcesOf(host)).toEqual([]);
    expect(supersededResourcesOf(base).map((e) => e.state.properties['RestApiId'])).toEqual(['api-b']);
  });

  it("a deferred op's old stage is pending only while an entry names that same stage", () => {
    const prev = stageOn('api-a');
    expect(deferredDeleteStillPending([kept('Stage', stageOn('api-b'))], prev, STAGE)).toBe(false);
    expect(deferredDeleteStillPending([kept('Stage', stageOn('api-a'))], prev, STAGE)).toBe(true);
    expect(deferredDeleteStillPending(undefined, prev, STAGE)).toBe(true);
  });
});
