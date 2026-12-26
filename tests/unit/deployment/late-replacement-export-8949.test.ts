/**
 * go-to-k/cdkd#8949, through the real `DeployEngine`: a replacement the plan
 * did not know of (a value settled during the deploy, `--replace`, a provider
 * that replaces inside `update()`) while another stack imports an export that
 * reads the resource. CloudFormation refuses to change the export and rolls
 * back with the old resource in place (measured 2026-12-23).
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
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

import { childrenLostWith } from '../../../src/deployment/child-of-recreated-parent.js';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { inRunConsumersOf } from '../../../src/deployment/in-run-consumers.js';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import {
  findAffectedExports,
  inRunStackKey,
  type UnmovedExport,
} from '../../../src/deployment/export-change-guard.js';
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
const DOMAINS = ['AWS::OpenSearchService::Domain', 'AWS::Elasticsearch::Domain'];
const DOMAIN_ARN = 'arn:aws:es:us-east-1:123456789012:domain/d';
const arnOf = (name: unknown): string => `arn:aws:sqs:us-east-1:123456789012:${String(name)}`;

type Props = Record<string, unknown>;
interface Case {
  resources: Record<string, { type: string; old: Props; next: Props; retain?: boolean }>;
  parameters?: Record<string, unknown>;
  exportValue: unknown;
  published: string;
  /** Levels of the DAG, in order. */
  levels: string[][];
  options?: Record<string, unknown>;
  imported?: boolean;
  /** What the importing consumer's rollback left beside its empty record. */
  rolledBackConsumer?: { segment: Record<string, unknown> };
  conditions?: Record<string, unknown>;
  update?: (
    id: string,
    props: Props,
    beforeReplace: () => Promise<void>
  ) => Promise<Record<string, unknown> | undefined> | Record<string, unknown> | undefined;
}

function attributesOf(type: string, props: Props): Record<string, unknown> {
  if (type === QUEUE) return { Arn: arnOf(props['QueueName']), QueueName: props['QueueName'] };
  if (type === PARAM) return { Value: props['Value'], Type: props['Type'] };
  if (DOMAINS.includes(type)) return { Arn: DOMAIN_ARN };
  return {};
}
function physicalIdOf(type: string, props: Props, tag: string): string {
  if (type === QUEUE) return `https://sqs.us-east-1.amazonaws.com/123456789012/${String(props['QueueName'])}`;
  if (type === PARAM) return String(props['Name']);
  if (DOMAINS.includes(type)) return `domain-${tag}`;
  if (type === 'AWS::Lambda::Function') return String(props['FunctionName']);
  return `${TOPIC_ARN}:${tag}`;
}

async function deploy(c: Case) {
  const calls: string[] = [];
  const provider = {
    create: vi.fn(async (id: string, type: string, props: Props) => {
      calls.push(`create ${id}`);
      return { physicalId: physicalIdOf(type, props, 'new'), attributes: attributesOf(type, props) };
    }),
    update: vi.fn(
      async (
        id: string,
        pid: string,
        type: string,
        props: Props,
        _previous: Props,
        context?: { beforeReplace?: () => Promise<void> }
      ) => {
        calls.push(`update ${id}`);
        const beforeReplace = async (): Promise<void> => context?.beforeReplace?.();
        return {
          physicalId: pid,
          attributes: attributesOf(type, props),
          ...(await c.update?.(id, props, beforeReplace)),
        };
      }
    ),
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
    ...(c.rolledBackConsumer && { resources: {}, outputs: {} }),
  };
  const saved: StackState[] = [];
  const template = {
    ...(c.parameters && { Parameters: c.parameters }),
    ...(c.conditions && { Conditions: c.conditions }),
    Resources: Object.fromEntries(
      Object.entries(c.resources).map(([id, r]) => [
        id,
        { Type: r.type, Properties: r.next, ...(r.retain && { UpdateReplacePolicy: 'Retain' }) },
      ])
    ),
    Outputs: { Exported: { Value: c.exportValue, Export: { Name: EXPORT } } },
  } as unknown as CloudFormationTemplate;
  const listRetiringExports = vi.fn().mockResolvedValue(undefined);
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
      saveState: vi.fn(async (_stack: string, _region: string, state: StackState) => {
        saved.push(structuredClone(state));
        return 'etag';
      }),
      getStateIfExists: vi.fn(async () => ({ state: producer, etag: 'e0' })),
      loadRollbackJournal: vi.fn(async (name: string) =>
        name === 'Consumer' && c.rolledBackConsumer
          ? { segments: [c.rolledBackConsumer.segment] }
          : null
      ),
      loadCreateTokenLedger: vi.fn().mockResolvedValue(null),
      listNestedStackNames: vi.fn().mockResolvedValue([]),
      lockUnderPrefix: vi.fn().mockResolvedValue(false),
      prefix: 'cdkd',
      purgeRollbackJournalVersions: vi.fn().mockResolvedValue(undefined),
      rollbackJournalReadAbsent: vi.fn().mockReturnValue(false),
      warmConnections: vi.fn().mockResolvedValue(undefined),
      appendRollbackJournalSegment: vi.fn(),
      popRollbackJournalSegment: vi.fn(),
      deleteRollbackJournal: vi.fn(),
    } as never,
    {
      acquireLockWithRetry: vi.fn().mockResolvedValue(true),
      releaseLock: vi.fn(),
      listRetiringExports,
    } as never,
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
  return { calls, thrown, listStacks, listRetiringExports, saved };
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
/** An encrypted domain that now reads its flag from a parameter recorded as `false`. */
const domain = (type: string, settled: string): Case => ({
  resources: {
    P: {
      type: PARAM,
      old: { Name: '/p', Type: 'String', Value: 'false', Description: 'a' },
      next: { Name: '/p', Type: 'String', Value: settled, Description: 'b' },
    },
    D: {
      type,
      old: { EncryptionAtRestOptions: { Enabled: true } },
      next: { EncryptionAtRestOptions: { Enabled: VALUE } },
    },
  },
  exportValue: { 'Fn::GetAtt': ['D', 'Arn'] },
  published: DOMAIN_ARN,
  levels: [['P'], ['D']],
  options: { forceStatefulRecreation: true },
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

/** An ad configuration named by a parameter recorded as empty, which this deploy may fill in. */
const ad = (settled: string, name: unknown = VALUE): Case => ({
  resources: {
    P: {
      type: PARAM,
      old: { Name: '/p', Type: 'String', Value: '', Description: 'a' },
      next: { Name: '/p', Type: 'String', Value: settled, Description: 'b' },
    },
    A: { type: 'AWS::IVS::AdConfiguration', old: { Name: 'alpha' }, next: { Name: name } },
  },
  exportValue: { Ref: 'A' },
  published: `${TOPIC_ARN}:old`,
  levels: [['P'], ['A']],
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
    const saved = run.saved.at(-1)!;
    expect(saved.resources['Q']?.properties).toEqual({ QueueName: 'q1' });
    expect(saved.resources['P']?.properties?.['Value']).toBe('q1');
  });

  it('lets a name through that reads empty only before the deploy', async () => {
    const run = await deploy(ad('beta'));
    expect(run.thrown).toBeUndefined();
    expect(run.calls).toEqual(['update P', 'update A']);
  });

  it('refuses a name that still resolves to empty before the resource is touched', async () => {
    const run = await deploy(ad(''));
    refusedNaming(run.thrown);
    expect(run.calls).not.toContain('create A');
    expect(run.calls).not.toContain('delete A');
  });

  it('still refuses a stateful type in the plan, before the resource it reads is updated', async () => {
    const group = ad('STANDARD');
    group.resources['A'] = {
      type: 'AWS::Logs::LogGroup',
      old: { LogGroupName: 'g', LogGroupClass: 'INFREQUENT_ACCESS' },
      next: { LogGroupName: 'g', LogGroupClass: VALUE },
    };
    const run = await deploy({ ...group, imported: false });
    expect(String((run.thrown as Error | undefined)?.message)).toContain('--force-stateful-recreation');
    expect(run.calls).toEqual([]);
  });

  it('refuses a name the template empties before anything is sent', async () => {
    const run = await deploy(ad('beta', ''));
    refusedNaming(run.thrown);
    expect(run.calls).toEqual([]);
  });

  it('replaces the queue when no stack imports the export', async () => {
    const run = await deploy({ ...named('q2'), imported: false });
    expect(run.thrown).toBeUndefined();
    expect(run.calls).toEqual(['update P', 'create Q', 'delete Q']);
    // #9308: the late check lists the export in the lock before it reads consumers.
    expect(run.listRetiringExports.mock.calls).toContainEqual(['Producer', 'us-east-1', [EXPORT]]);
    expect(run.listRetiringExports.mock.invocationCallOrder[0]).toBeLessThan(
      run.listStacks.mock.invocationCallOrder[0]!
    );
  });

  it('replaces the queue when the only importer is a consumer whose first deploy rolled back', async () => {
    const segment = { reason: 'auto-rollback-clean', initialDeploy: true, operations: [] };
    const run = await deploy({ ...named('q2'), rolledBackConsumer: { segment } });
    expect(run.thrown).toBeUndefined();
    expect(run.calls).toEqual(['update P', 'create Q', 'delete Q']);

    const kept = { ...segment, reason: 'no-rollback-failure' };
    refusedNaming((await deploy({ ...named('q2'), rolledBackConsumer: { segment: kept } })).thrown);
  });

  it('replaces the queue when the consumer deploys in the same run', async () => {
    const run = await deploy({
      ...named('q2'),
      options: {
        inRunConsumers: inRunConsumersOf(['Producer', 'Consumer'], {
          keyOf: (n) => inRunStackKey(n, 'us-east-1'),
          dependenciesOf: (n) => (n === 'Consumer' ? ['Producer'] : []),
          importsOf: () => undefined,
        })('Producer'),
      },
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
    expect(run.calls).toEqual(['update Q', 'create Q', 'delete Q']);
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

  it('refuses before the provider deletes, when only the provider finds it must replace', async () => {
    const steps: string[] = [];
    const run = await deploy({
      ...inPlaceQueue({}),
      update: async (_id, _props, beforeReplace) => {
        steps.push('decided');
        await beforeReplace();
        steps.push('deleted the old one');
        return { physicalId: 'q-new', wasReplaced: true };
      },
    });
    refusedNaming(run.thrown);
    expect(steps).toEqual(['decided']);
    expect(run.calls).toEqual(['update Q']);
  });

  it.each([
    ['a Ref', { Ref: 'F' }],
    ['a literal name', 'f'],
  ])('refuses a same-name replacement before it deletes a child exported through %s', async (_l, parent) => {
    const fn = { FunctionName: 'f', Role: 'arn:aws:iam::123456789012:role/r' };
    const run = await deploy({
      resources: {
        F: {
          type: 'AWS::Lambda::Function',
          old: { ...fn, Description: 'a' },
          next: { ...fn, Description: 'b' },
        },
        V: {
          type: 'AWS::Lambda::Version',
          old: { FunctionName: 'f' },
          next: { FunctionName: parent },
        },
      },
      exportValue: { Ref: 'V' },
      published: `${TOPIC_ARN}:old`,
      levels: [['F'], ['V']],
      options: { replace: true, forceStatefulRecreation: true },
      update: unsupported,
    });
    refusedNaming(run.thrown);
    expect(run.calls).toEqual(['update F']);
  });

  it('refuses at plan time when the export reads the queue through a computed attribute name', async () => {
    const run = await deploy({
      ...inPlaceQueue({}),
      resources: {
        Q: { type: QUEUE, old: { QueueName: 'q1' }, next: { QueueName: 'q2' } },
      },
      exportValue: { 'Fn::GetAtt': ['Q', { Ref: 'AWS::NoSuchName' }] },
    });
    refusedNaming(run.thrown);
    expect(run.calls).toEqual([]);
  });

  const byName = { 'Fn::GetAtt': ['P', { Ref: 'Attr' }] };
  it.each([
    ['alone', byName, 'q1'],
    ['beside a literal read of it', { 'Fn::Join': ['-', [{ Ref: 'P' }, byName]] }, '/p-q1'],
  ])('compares, after the update, an export read through a computed attribute name %s', async (_l, exportValue, published) => {
    const run = await deploy({
      parameters: { Attr: { Type: 'String', Default: 'Value', NoEcho: true } },
      resources: { P: param('q1', 'q2') },
      exportValue,
      published,
      levels: [['P']],
    });
    refusedNaming(run.thrown);
    expect(run.calls).toEqual(['update P', 'update P']);
  });

  it('refuses a same-name replacement before it deletes an exported permission of an alias', async () => {
    const fn = { FunctionName: 'f', Role: 'arn:aws:iam::123456789012:role/r' };
    const permission = { FunctionName: 'f:live', Action: 'lambda:InvokeFunction', Principal: '*' };
    const run = await deploy({
      resources: {
        F: {
          type: 'AWS::Lambda::Function',
          old: { ...fn, Description: 'a' },
          next: { ...fn, Description: 'b' },
        },
        Perm: { type: 'AWS::Lambda::Permission', old: permission, next: permission },
      },
      exportValue: { Ref: 'Perm' },
      published: `${TOPIC_ARN}:old`,
      levels: [['F'], ['Perm']],
      options: { replace: true, forceStatefulRecreation: true },
      update: unsupported,
    });
    refusedNaming(run.thrown);
    expect(run.calls).toEqual(['update F']);
  });

  const ARN = 'arn:aws:lambda:us-east-1:123456789012:function';
  const ALIAS = ['AWS::Lambda::Alias', `${ARN}:f:live`] as const;
  const FUNCTION = ['AWS::Lambda::Function', 'f'] as const;
  it.each([
    [ALIAS, 'f:live', true],
    [ALIAS, '123456789012:function:f:live', true],
    [ALIAS, `${ARN}:f:live`, true],
    [ALIAS, 'f:other', false],
    [ALIAS, 'g:live', false],
    [ALIAS, 'f', false],
    [ALIAS, `${ARN}:f`, false],
    [FUNCTION, 'f', true],
    [FUNCTION, 'f:live', true],
    [FUNCTION, '123456789012:function:f', true],
    [FUNCTION, '123456789012:function:f:live', true],
    [FUNCTION, `${ARN}:f`, true],
    [FUNCTION, `${ARN}:f:live`, true],
    [FUNCTION, 'g', false],
    [FUNCTION, `${ARN}:g:f`, false],
    [['AWS::Lambda::Function', 'arn'], 'arn', true],
    [['AWS::Lambda::Function', 'arn'], 'arn:live', true],
    [['AWS::Lambda::Alias', `${ARN}:arn:live`], 'arn:live', true],
  ])('%s: a permission of the literal %s goes with it: %s', ([type, physicalId], FunctionName, found) => {
    const lost = childrenLostWith('Parent', {
      templateResources: {
        Parent: { Type: type, Properties: {} },
        Perm: { Type: 'AWS::Lambda::Permission', Properties: { FunctionName } },
      },
      records: {
        Parent: { resourceType: type, physicalId },
        Perm: {
          resourceType: 'AWS::Lambda::Permission',
          physicalId: 'p',
          properties: { FunctionName },
        },
      },
    });
    expect(lost.has('Perm')).toBe(found);
  });

  it('ignores a dynamic reference in the arm of Fn::If that is not taken', async () => {
    const run = await deploy({
      parameters: { Attr: { Type: 'String', Default: 'Type', NoEcho: true } },
      conditions: { Off: { 'Fn::Equals': ['a', 'b'] } },
      resources: { P: param('q1', 'q2') },
      exportValue: {
        'Fn::If': [
          'Off',
          '{{resolve:secretsmanager:s:SecretString:k}}',
          { 'Fn::GetAtt': ['P', { Ref: 'Attr' }] },
        ],
      },
      published: 'String',
      levels: [['P']],
    });
    expect(run.thrown).toBeUndefined();
  });

  it('allows a late rename that retains the function a literally named child is stored in', async () => {
    const role = 'arn:aws:iam::123456789012:role/r';
    const run = await deploy({
      resources: {
        P: param('f', 'g'),
        F: {
          type: 'AWS::Lambda::Function',
          old: { FunctionName: 'f', Role: role },
          next: { FunctionName: VALUE, Role: role },
          retain: true,
        },
        V: {
          type: 'AWS::Lambda::Version',
          old: { FunctionName: 'f' },
          next: { FunctionName: 'f' },
        },
      },
      exportValue: { Ref: 'V' },
      published: `${TOPIC_ARN}:old`,
      levels: [['P'], ['F'], ['V']],
      options: { forceStatefulRecreation: true },
    });
    expect(run.thrown).toBeUndefined();
    expect(run.calls).toEqual(['update P', 'create F']);
  });

  it('ignores a planned replacement read only in the arm of Fn::If that is not taken', async () => {
    const run = await deploy({
      ...subscription('MessageBody'),
      conditions: { Off: { 'Fn::Equals': ['a', 'b'] } },
      exportValue: { 'Fn::If': ['Off', { Ref: 'S' }, 'fixed'] },
      published: 'fixed',
    });
    expect(run.thrown).toBeUndefined();
  });

  it('ignores a read in the arm of Fn::If that is not taken', async () => {
    const run = await deploy({
      ...named('q2'),
      conditions: { Off: { 'Fn::Equals': ['a', 'b'] } },
      exportValue: { 'Fn::If': ['Off', { 'Fn::GetAtt': ['Q', 'Arn'] }, 'fixed'] },
      published: 'fixed',
    });
    expect(run.thrown).toBeUndefined();
    expect(run.listStacks).not.toHaveBeenCalled();
  });

  it('under --no-rollback keeps the old queue recorded and the parameter as updated', async () => {
    const run = await deploy({ ...named('q2'), options: { noRollback: true } });
    refusedNaming(run.thrown);
    expect(run.calls).toEqual(['update P']);
    const saved = run.saved.at(-1)!;
    expect(saved.resources['Q']?.properties).toEqual({ QueueName: 'q1' });
    expect(saved.resources['P']?.properties?.['Value']).toBe('q2');
    expect(saved.outputs[EXPORT]).toBe(arnOf('q1'));
  });

  it.each(['pre-***', 'pre-{{resolve:secretsmanager:s}}'])(
    'never compares an export recorded as %s',
    async (published) => {
      const unmoved: UnmovedExport[] = [];
      await findAffectedExports({
        template: {
          Resources: {},
          Outputs: { O: { Value: { Ref: 'S' }, Export: { Name: EXPORT } } },
        } as unknown as CloudFormationTemplate,
        conditions: {},
        changes: new Map(),
        currentState: { outputs: { [EXPORT]: published }, exportNames: [EXPORT] },
        resolve: async () => published,
        replaces: () => false,
        unmoved,
      });
      expect(unmoved.map((entry) => entry.comparable)).toEqual([false]);
    }
  );

  it('refuses an in-place move of the exported attribute at plan time', async () => {
    const run = await deploy({ ...named('q2'), exportValue: VALUE, published: 'q1' });
    refusedNaming(run.thrown);
    expect(run.calls).toEqual([]);
  });
});

/** A provider that replaces on its own must ask first; the scan is over every provider source. */
describe('providers that replace inside update()', () => {
  const root = join(import.meta.dirname, '../../../src/provisioning/providers');
  const replacing = readdirSync(root, { recursive: true, encoding: 'utf8' })
    .filter((file) => file.endsWith('.ts'))
    .map((file) => [file, readFileSync(join(root, file), 'utf8')] as const)
    .filter(([, text]) => /\bwasReplaced(: (?!false\b|boolean\b)|,|\s*\})/.test(text));
  // Issues a new URL and deletes nothing; the comparison after the updates covers it.
  // A custom resource's handler replaces it; only the update's answer tells.
  const exempt = new Set([
    'wait-condition-handle-provider.ts',
    join('custom-resource', 'create-update.ts'),
  ]);

  it('finds the known ones', () => {
    expect(replacing.length).toBeGreaterThanOrEqual(9);
  });

  it.each(replacing.filter(([file]) => !exempt.has(file)))('%s awaits beforeReplace', (_f, text) => {
    const asked = /await (?:\w+\?\.)?beforeReplace\?\.\('(create|delete)-first'\)/.exec(text);
    expect(asked).not.toBeNull();
    // 'create-first' lets a failure be read as "the old resource was never touched".
    const firstCall = /this\.(create|delete)\w*\(/.exec(text.slice(asked!.index))?.[1];
    expect(asked![1]).toBe(firstCall ?? 'delete');
    if (asked![1] === 'create') {
      const afterAsk = text.slice(asked!.index);
      // The copy the create made, so the caller's record names it before the old one goes.
      const noted = afterAsk.search(
        /await \w+\?\.beforeOldDelete\?\.\(\{\s*physicalId: createResult\.physicalId,\s*attributes: createResult\.attributes,\s*\}\)/
      );
      expect(noted).toBeGreaterThan(-1);
      expect(noted).toBeLessThan(afterAsk.search(/await this\.delete\w*\(/));
    }
  });
});

describe.each(DOMAINS)('a possible encryption switch-off of an exported %s (#8964)', (type) => {
  it('deploys when the flag settles on, as without a consumer', async () => {
    const run = await deploy(domain(type, 'true'));
    expect(run.thrown).toBeUndefined();
    expect(run.calls).toEqual(['update P']);
  });

  it('refuses before the domain is touched when the flag settles off', async () => {
    const run = await deploy(domain(type, 'false'));
    refusedNaming(run.thrown);
    expect(run.calls).toEqual(['update P', 'update P']);
  });

  // Judged later, the refusal would come after a new domain was created, and with `--replace` on a
  // named domain possibly after the old one was deleted.
  it('refuses at the plan for an exported resource that is named after the domain', async () => {
    const base = domain(type, 'false');
    const run = await deploy({
      ...base,
      resources: {
        ...base.resources,
        Q: { type: QUEUE, old: { QueueName: 'domain-old' }, next: { QueueName: { Ref: 'D' } } },
      },
      exportValue: { 'Fn::GetAtt': ['Q', 'Arn'] },
      published: arnOf('domain-old'),
      levels: [['P'], ['D'], ['Q']],
    });
    refusedNaming(run.thrown);
    expect(run.calls).toEqual([]);
  });

  it('replaces the domain when the flag settles off and no stack imports the export', async () => {
    const run = await deploy({ ...domain(type, 'false'), imported: false });
    expect(run.thrown).toBeUndefined();
    expect(run.calls.filter((call) => call.endsWith(' D')).sort()).toEqual(['create D', 'delete D']);
  });
});
