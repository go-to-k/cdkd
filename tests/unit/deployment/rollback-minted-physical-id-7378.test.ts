/**
 * go-to-k/cdkd#7378: reversing a replacement re-adopts a surviving old
 * resource. For a type whose physical id is an id AWS mints per resource
 * (`sg-…`, an ELBv2 ARN), the survivor found under that id is the recorded
 * resource, so the "could not prove" warning of #6655 D5 is not printed; a
 * type whose id is a name keeps it.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  replayRollback,
  type CompletedOperation,
  type RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor.js';
import { RESOURCE_NOT_FOUND } from '../../../src/types/resource.js';
import type { ResourceState } from '../../../src/types/state.js';
import {
  PHYSICAL_ID_IS_IDENTITY_TYPES,
  SURVIVOR_IDENTITY_ATTRIBUTES,
} from '../../../src/deployment/recorded-identity-attributes.js';

vi.mock('../../../src/deployment/retry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/deployment/retry.js')>();
  return { ...actual, withRetry: vi.fn((fn: () => Promise<unknown>) => fn()) };
});

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({ tag: 'process-global' }),
  setAwsClients: vi.fn(),
  AwsClients: vi.fn(),
}));

const CASES: ReadonlyArray<readonly [string, string, string]> = [
  ['AWS::EC2::SecurityGroup', 'sg-0aaaaaaaaaaaaaaaa', 'sg-0bbbbbbbbbbbbbbbb'],
  [
    'AWS::ElasticLoadBalancingV2::TargetGroup',
    'arn:aws:elasticloadbalancing:us-east-1:123456789012:targetgroup/tg/a7f8c37c145691a7',
    'arn:aws:elasticloadbalancing:us-east-1:123456789012:targetgroup/tg/dba377a9ed0d3531',
  ],
];

describe('reverse replacement of a survivor whose physical id is AWS-minted (#7378)', () => {
  let live: Set<string>;
  let provider: Record<string, unknown> & {
    create: ReturnType<typeof vi.fn>;
    delete: ReturnType<typeof vi.fn>;
  };
  let warns: string[];
  let ctx: RollbackExecutorContext;

  beforeEach(() => {
    live = new Set();
    provider = {
      create: vi.fn(async () => ({ physicalId: 'recreated', attributes: {} })),
      delete: vi.fn(async (_l: string, physicalId: string) => {
        live.delete(physicalId);
      }),
      readCurrentState: vi.fn(async (physicalId: string) =>
        live.has(physicalId) ? { Name: 'x' } : RESOURCE_NOT_FOUND
      ),
    };
    warns = [];
    const logger = {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn((m: string) => warns.push(m)),
      error: vi.fn(),
      setLevel: vi.fn(),
      child: () => logger,
    } as unknown as RollbackExecutorContext['logger'];
    ctx = {
      region: 'us-east-1',
      logger,
      providerRegistry: {
        getProviderFor: (r: { provisionedBy?: string }) => ({
          provider,
          provisionedBy: r.provisionedBy ?? 'sdk',
        }),
      } as unknown as RollbackExecutorContext['providerRegistry'],
    };
  });

  const rec = (type: string, physicalId: string): ResourceState => ({
    physicalId,
    resourceType: type,
    properties: { Name: physicalId },
    attributes: {},
    dependencies: [],
    provisionedBy: 'sdk',
  });

  const op = (
    type: string,
    oldId: string,
    newId: string,
    verdict: 'kept' | 'deferred'
  ): CompletedOperation => ({
    logicalId: 'Res',
    changeType: 'UPDATE',
    resourceType: type,
    provisionedBy: 'sdk',
    physicalId: newId,
    previousState: rec(type, oldId),
    oldResourceRetained: false,
    oldResourceMaySurvive: verdict,
  });

  const unverified = (): string[] => warns.filter((w) => w.includes('cdkd could not prove'));

  for (const [type, oldId, newId] of CASES) {
    for (const verdict of ['kept', 'deferred'] as const) {
      it(`${type} (${verdict}): re-adopts the survivor with no unverified warning`, async () => {
        live = new Set([oldId, newId]);
        const s = { Res: rec(type, newId) };
        const result = await replayRollback([op(type, oldId, newId, verdict)], s, 'S', ctx);
        expect(result.failures).toBe(0);
        expect(s['Res'].physicalId).toBe(oldId);
        expect(provider.create).not.toHaveBeenCalled();
        expect(unverified()).toEqual([]);
      });
    }
  }

  it('an ECS task definition revision ARN is proven too (go-to-k/cdkd#8320)', async () => {
    const type = 'AWS::ECS::TaskDefinition';
    const oldId = 'arn:aws:ecs:us-east-1:123456789012:task-definition/Td:2';
    const newId = 'arn:aws:ecs:us-east-1:123456789012:task-definition/Td:3';
    live = new Set([oldId, newId]);
    const s = { Res: rec(type, newId) };
    const result = await replayRollback([op(type, oldId, newId, 'deferred')], s, 'S', ctx);
    expect(result.failures).toBe(0);
    expect(s['Res'].physicalId).toBe(oldId);
    expect(unverified()).toEqual([]);
  });

  it('a type whose id is a name still warns (the control)', async () => {
    const type = 'AWS::SNS::Topic';
    live = new Set(['topic-old', 'topic-new']);
    const s = { Res: rec(type, 'topic-new') };
    const result = await replayRollback([op(type, 'topic-old', 'topic-new', 'deferred')], s, 'S', ctx);
    expect(result.failures).toBe(0);
    expect(unverified()).toHaveLength(1);
  });

  it('an AWS-minted survivor that is gone is re-created, not re-adopted', async () => {
    const [type, oldId, newId] = CASES[0]!;
    live = new Set([newId]);
    const s = { Res: rec(type, newId) };
    const result = await replayRollback([op(type, oldId, newId, 'deferred')], s, 'S', ctx);
    expect(result.failures).toBe(0);
    expect(provider.create).toHaveBeenCalledTimes(1);
  });

  it('a security group recorded under its NAME (Cloud Control, no VpcId) still warns', async () => {
    const type = 'AWS::EC2::SecurityGroup';
    live = new Set(['my-group', 'sg-0bbbbbbbbbbbbbbbb']);
    const s = { Res: rec(type, 'sg-0bbbbbbbbbbbbbbbb') };
    const result = await replayRollback(
      [op(type, 'my-group', 'sg-0bbbbbbbbbbbbbbbb', 'deferred')],
      s,
      'S',
      ctx
    );
    expect(result.failures).toBe(0);
    expect(unverified()).toHaveLength(1);
  });

  it('no type is both minted-id and identity-attribute keyed', () => {
    for (const type of Object.keys(PHYSICAL_ID_IS_IDENTITY_TYPES)) {
      expect(Object.hasOwn(SURVIVOR_IDENTITY_ATTRIBUTES, type)).toBe(false);
    }
  });
});
