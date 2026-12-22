/**
 * go-to-k/cdkd#8949, through the real `DeployEngine`: a replacement the plan
 * did not know of (a value settled during the deploy, `--replace`, a provider
 * that replaces inside `update()`) while another stack imports an export that
 * reads the resource. CloudFormation refuses to change the export and rolls
 * back with the old resource in place (measured 2026-12-23).
 */
import { describe, it, expect, vi } from 'vite-plus/test';

const log = vi.hoisted(() => {
  const fns = {
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: (): unknown => fns,
  };
  return fns;
});
vi.mock('../../../src/utils/logger.js', () => ({ getLogger: () => log }));
vi.mock('../../../src/utils/aws-clients.js', () => {
  const clients = (region: string): Record<string, unknown> => ({
    sts: { send: async () => ({ Account: '123456789012' }) },
    credentialConfig: {},
    config: { region: () => Promise.resolve(region) },
    withRegion: (target: string) => clients(target),
  });
  return { getAwsClients: () => clients('us-east-1') };
});
vi.mock('@aws-sdk/client-cloudformation', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-cloudformation')>();
  return {
    ...actual,
    CloudFormationClient: vi.fn(() => ({
      send: () => Promise.reject(new Error('DescribeType unavailable in this test')),
    })),
  };
});
vi.mock('p-limit', () => ({ default: vi.fn(() => <T>(fn: () => T) => fn()) }));

import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import { inRunStackKey } from '../../../src/deployment/export-change-guard.js';
import {
  ExportInUseError,
  ResourceUpdateNotSupportedError,
} from '../../../src/utils/error-handler.js';
import { STATE_SCHEMA_VERSION_CURRENT } from '../../../src/types/state.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceState, StackState } from '../../../src/types/state.js';

const EXPORT = 'Producer:Value';
const QUEUE = 'AWS::SQS::Queue';
const PARAM = 'AWS::SSM::Parameter';
const SUB = 'AWS::SNS::Subscription';
const TOPIC_ARN = 'arn:aws:sns:us-east-1:123456789012:t';
const arnOf = (name: unknown): string => `arn:aws:sqs:us-east-1:123456789012:${String(name)}`;

type Props = Record<string, unknown>;
interface Case {
  resources: Record<string, { type: string; old: Props; next: Props }>;
  exportValue: unknown;
  published: string;
  /** Levels of the DAG, in order. */
  levels: string[][];
  options?: Record<string, unknown>;
  imported?: boolean;
  update?: (id: string, props: Props) => Record<string, unknown> | undefined;
}

function attributesOf(type: string, props: Props): Record<string, unknown> {
  if (type === QUEUE) return { Arn: arnOf(props['QueueName']), QueueName: props['QueueName'] };
  if (type === PARAM) return { Value: props['Value'], Type: props['Type'] };
  return {};
}
function physicalIdOf(type: string, props: Props, tag: string): string {
  if (type === QUEUE) return `https://sqs.us-east-1.amazonaws.com/123456789012/${String(props['QueueName'])}`;
  if (type === PARAM) return String(props['Name']);
  return `${TOPIC_ARN}:${tag}`;
}

async function deploy(c: Case) {
  const calls: string[] = [];
  const provider = {
    create: vi.fn(async (id: string, type: string, props: Props) => {
      calls.push(`create ${id}`);
      return { physicalId: physicalIdOf(type, props, 'new'), attributes: attributesOf(type, props) };
    }),
    update: vi.fn(async (id: string, pid: string, type: string, props: Props) => {
      calls.push(`update ${id}`);
      return { physicalId: pid, attributes: attributesOf(type, props), ...c.update?.(id, props) };
    }),
    delete: vi.fn(async (id: string) => {
      calls.push(`delete ${id}`);
    }),
    getAttribute: vi.fn(),
  };
  const producer = {
    version: STATE_SCHEMA_VERSION_CURRENT,
    stackName: 'Producer',
    region: 'us-east-1',
    resources: Object.fromEntries(
      Object.entries(c.resources).map(([id, r]) => [
        id,
        {
          physicalId: physicalIdOf(r.type, r.old, 'old'),
          resourceType: r.type,
          properties: r.old,
          attributes: attributesOf(r.type, r.old),
          dependencies: [],
          provisionedBy: 'sdk',
        } as unknown as ResourceState,
      ])
    ),
    outputs: { Exported: c.published, [EXPORT]: c.published },
    exportNames: [EXPORT],
    lastModified: 0,
  } as StackState;
  const consumer = {
    imports:
      c.imported === false
        ? []
        : [{ sourceStack: 'Producer', sourceRegion: 'us-east-1', exportName: EXPORT }],
  };
  const template = {
    Resources: Object.fromEntries(
      Object.entries(c.resources).map(([id, r]) => [id, { Type: r.type, Properties: r.next }])
    ),
    Outputs: { Exported: { Value: c.exportValue, Export: { Name: EXPORT } } },
  } as unknown as CloudFormationTemplate;
  const listStacks = vi.fn().mockResolvedValue([
    { stackName: 'Producer', region: 'us-east-1' },
    { stackName: 'Consumer', region: 'us-east-1' },
  ]);
  const engine = new DeployEngine(
    {
      getState: vi.fn(async (name: string) =>
        name === 'Producer' ? { state: producer, etag: 'e0' } : { state: consumer, etag: 'c0' }
      ),
      listStacks,
      saveState: vi.fn(async () => 'etag'),
      getStateIfExists: vi.fn(async () => ({ state: producer, etag: 'e0' })),
      loadRollbackJournal: vi.fn().mockResolvedValue(null),
      purgeRollbackJournalVersions: vi.fn().mockResolvedValue(undefined),
      rollbackJournalReadAbsent: vi.fn().mockReturnValue(false),
      warmConnections: vi.fn().mockResolvedValue(undefined),
      appendRollbackJournalSegment: vi.fn(),
      popRollbackJournalSegment: vi.fn(),
      deleteRollbackJournal: vi.fn(),
    } as never,
    { acquireLockWithRetry: vi.fn().mockResolvedValue(true), releaseLock: vi.fn() } as never,
    {
      buildGraph: vi.fn().mockReturnValue({}),
      getExecutionLevels: vi.fn().mockReturnValue(c.levels),
      getDirectDependencies: vi.fn((_dag: unknown, id: string) => {
        const at = c.levels.findIndex((level) => level.includes(id));
        return at > 0 ? c.levels[at - 1] : [];
      }),
    } as never,
    new DiffCalculator(),
    {
      getProvider: vi.fn().mockReturnValue(provider),
      getProviderFor: vi.fn().mockReturnValue({ provider, provisionedBy: 'sdk' }),
      getRegisteredTypes: vi.fn().mockReturnValue([]),
      validateResourceTypes: vi.fn(),
      validateResourceProperties: vi.fn(),
    } as never,
    { dryRun: false, ...c.options },
    'us-east-1'
  );
  let thrown: unknown;
  await engine.deploy('Producer', template).catch((e: unknown) => {
    thrown = e;
  });
  return { calls, thrown, listStacks };
}

const param = (old: string, next: string) => ({
  type: PARAM,
  old: { Name: '/p', Type: 'String', Value: old },
  next: { Name: '/p', Type: 'String', Value: next },
});
const VALUE = { 'Fn::GetAtt': ['P', 'Value'] };

/** The queue's name comes from a parameter this deploy updates in place. */
const named = (next: string, name: unknown = VALUE): Case => ({
  resources: {
    P: param('q1', next),
    Q: { type: QUEUE, old: { QueueName: 'q1' }, next: { QueueName: name } },
  },
  exportValue: { 'Fn::GetAtt': ['Q', 'Arn'] },
  published: arnOf('q1'),
  levels: [['P'], ['Q']],
});
/** A replacement `--replace` takes when the update is refused. */
const unsupported = (id: string): Record<string, unknown> => {
  throw new ResourceUpdateNotSupportedError(QUEUE, id, 'not updatable');
};
const inPlaceQueue = (extra: Partial<Case>): Case => ({
  resources: {
    Q: {
      type: QUEUE,
      old: { QueueName: 'q1', DelaySeconds: 1 },
      next: { QueueName: 'q1', DelaySeconds: 2 },
    },
  },
  exportValue: { 'Fn::GetAtt': ['Q', 'Arn'] },
  published: arnOf('q1'),
  levels: [['Q']],
  ...extra,
});
/** SNS cannot change the policy and its scope together, so the provider replaces. */
const subscription = (scope: unknown): Case => ({
  resources: {
    P: param('MessageAttributes', 'MessageBody'),
    S: {
      type: SUB,
      old: {
        TopicArn: TOPIC_ARN,
        Protocol: 'sqs',
        Endpoint: arnOf('q1'),
        FilterPolicy: { a: ['x'] },
        FilterPolicyScope: 'MessageAttributes',
      },
      next: {
        TopicArn: TOPIC_ARN,
        Protocol: 'sqs',
        Endpoint: arnOf('q1'),
        FilterPolicy: { a: ['y'] },
        FilterPolicyScope: scope,
      },
    },
  },
  exportValue: { Ref: 'S' },
  published: `${TOPIC_ARN}:old`,
  levels: [['P'], ['S']],
});

const refusedNaming = (thrown: unknown): void => {
  let cause = thrown;
  while (cause instanceof Error && !(cause instanceof ExportInUseError)) cause = cause.cause;
  expect(cause).toBeInstanceOf(ExportInUseError);
  expect((cause as Error).message).toContain('Consumer (us-east-1): imports export');
};

describe('a replacement found during the deploy, of a resource an imported export reads (#8949)', () => {
  it('refuses before the queue is touched, and rolls the parameter back', async () => {
    const run = await deploy(named('q2'));
    refusedNaming(run.thrown);
    expect(run.calls).toEqual(['update P', 'update P']);
  });

  it('replaces the queue when no stack imports the export', async () => {
    const run = await deploy({ ...named('q2'), imported: false });
    expect(run.thrown).toBeUndefined();
    expect(run.calls).toEqual(['update P', 'create Q', 'delete Q']);
  });

  it('replaces the queue when the consumer deploys in the same run', async () => {
    const run = await deploy({
      ...named('q2'),
      options: { inRunStacks: new Set([inRunStackKey('Consumer', 'us-east-1')]) },
    });
    expect(run.thrown).toBeUndefined();
    expect(run.calls).toEqual(['update P', 'create Q', 'delete Q']);
  });

  it('does not refuse, or read any consumer, when the value settles on the same name', async () => {
    const name = { 'Fn::Select': [0, { 'Fn::Split': [',', VALUE] }] };
    const run = await deploy({
      ...named('q1,b', name),
      resources: { ...named('q1,b', name).resources, P: param('q1,a', 'q1,b') },
    });
    expect(run.thrown).toBeUndefined();
    expect(run.calls).toEqual(['update P']);
    expect(run.listStacks).not.toHaveBeenCalled();
  });

  it('refuses the replacement --replace falls back to, before anything is deleted', async () => {
    const run = await deploy(inPlaceQueue({ options: { replace: true }, update: unsupported }));
    refusedNaming(run.thrown);
    expect(run.calls).toEqual(['update Q']);
  });

  it('refuses when a provider replaced the resource inside its own update', async () => {
    const run = await deploy(
      inPlaceQueue({
        update: (_id, props) =>
          props['DelaySeconds'] === 2
            ? { physicalId: 'q-new', wasReplaced: true, attributes: { Arn: arnOf('q-new') } }
            : undefined,
      })
    );
    refusedNaming(run.thrown);
  });

  it('accepts a provider replacement that keeps the exported value', async () => {
    const run = await deploy(
      inPlaceQueue({ update: () => ({ physicalId: 'q-new', wasReplaced: true }) })
    );
    expect(run.thrown).toBeUndefined();
    expect(run.listStacks).not.toHaveBeenCalled();
  });

  it('refuses at plan time a replacement the provider is planned to do', async () => {
    const run = await deploy(subscription('MessageBody'));
    refusedNaming(run.thrown);
    expect(run.calls).toEqual([]);
  });

  it('refuses before the update call when only the settled value makes the provider replace', async () => {
    const run = await deploy(subscription(VALUE));
    refusedNaming(run.thrown);
    expect(run.calls).not.toContain('update S');
  });

  it('refuses an in-place move of the exported attribute at plan time', async () => {
    const run = await deploy({ ...named('q2'), exportValue: VALUE, published: 'q1' });
    refusedNaming(run.thrown);
    expect(run.calls).toEqual([]);
  });
});
