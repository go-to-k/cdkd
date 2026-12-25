/**
 * go-to-k/cdkd#8950, through the real `DeployEngine` and `computeStackDiff`: a
 * topic reads `Fn::GetAtt: [Src, {Ref: Attr}]` and only `Src` changes.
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

import { computeStackDiff } from '../../../src/cli/commands/diff-recursive.js';
import { ProviderRegistry } from '../../../src/provisioning/provider-registry.js';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import { DagBuilder } from '../../../src/analyzer/dag-builder.js';
import { STATE_SCHEMA_VERSION_CURRENT } from '../../../src/types/state.js';
import type { S3StateBackend } from '../../../src/state/s3-state-backend.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { StackState } from '../../../src/types/state.js';

const TOPIC_ARN = 'arn:aws:sns:us-east-1:123456789012:t';
const state = (displayName = 'v1'): StackState =>
  ({
    version: STATE_SCHEMA_VERSION_CURRENT,
    stackName: 'Producer',
    region: 'us-east-1',
    resources: {
      Src: {
        physicalId: '/p',
        resourceType: 'AWS::SSM::Parameter',
        properties: { Name: '/p', Type: 'String', Value: 'v1' },
        attributes: { Value: 'v1', Type: 'String' },
        dependencies: [],
        provisionedBy: 'sdk',
      },
      Topic: {
        physicalId: TOPIC_ARN,
        resourceType: 'AWS::SNS::Topic',
        properties: { TopicName: 't', DisplayName: displayName },
        attributes: { TopicArn: TOPIC_ARN },
        dependencies: ['Src'],
        provisionedBy: 'sdk',
      },
    },
    outputs: { O: 'v1', shared: 'v1' },
    exportNames: ['shared'],
    lastModified: 0,
  }) as unknown as StackState;
const template = (
  attribute: unknown,
  parameter: Record<string, unknown> = {}
): CloudFormationTemplate =>
  ({
    Parameters: { Attr: { Type: 'String', Default: 'Value', ...parameter } },
    Resources: {
      Src: { Type: 'AWS::SSM::Parameter', Properties: { Name: '/p', Type: 'String', Value: 'v2' } },
      Topic: {
        Type: 'AWS::SNS::Topic',
        Properties: { TopicName: 't', DisplayName: { 'Fn::GetAtt': ['Src', attribute] } },
      },
    },
    Outputs: { O: { Value: { 'Fn::GetAtt': ['Src', attribute] }, Export: { Name: 'shared' } } },
  }) as unknown as CloudFormationTemplate;
const REF = { Ref: 'Attr' };
const JOIN = { 'Fn::Join': ['', ['Val', 'ue']] };

const backend = (displayName?: string) => ({
  getState: vi.fn(async () => ({ state: state(displayName), etag: 'e' })),
  listStacks: vi.fn().mockResolvedValue([
    { stackName: 'Producer', region: 'us-east-1' },
  ]),
  saveState: vi.fn(async () => 'etag'),
  loadRollbackJournal: vi.fn().mockResolvedValue(null),
  purgeRollbackJournalVersions: vi.fn().mockResolvedValue(undefined),
  rollbackJournalReadAbsent: vi.fn().mockReturnValue(false),
  warmConnections: vi.fn().mockResolvedValue(undefined),
  appendRollbackJournalSegment: vi.fn(),
  popRollbackJournalSegment: vi.fn(),
  deleteRollbackJournal: vi.fn(),
});

async function deploy(
  attribute: unknown,
  parameter?: Record<string, unknown>,
  displayName?: string
) {
  const updates: Array<[string, unknown]> = [];
  const provider = {
    create: vi.fn(),
    update: vi.fn(
      async (id: string, pid: string, _type: string, props: Record<string, unknown>) => {
        updates.push([id, props['Value'] ?? props['DisplayName']]);
        return { physicalId: pid, attributes: id === 'Src' ? { Value: props['Value'] } : {} };
      }
    ),
    delete: vi.fn(),
    getAttribute: vi.fn(),
  };
  const engine = new DeployEngine(
    backend(displayName) as never,
    { acquireLockWithRetry: vi.fn().mockResolvedValue(true), releaseLock: vi.fn(), listRetiringExports: vi.fn().mockResolvedValue(undefined) } as never,
    new DagBuilder(),
    new DiffCalculator(),
    {
      getProvider: vi.fn().mockReturnValue(provider),
      getProviderFor: vi.fn().mockReturnValue({ provider, provisionedBy: 'sdk' }),
      getRegisteredTypes: vi.fn().mockReturnValue([]),
      validateResourceTypes: vi.fn(),
      validateResourceProperties: vi.fn(),
    } as never,
    { dryRun: false },
    'us-east-1'
  );
  let thrown: unknown;
  await engine.deploy('Producer', template(attribute, parameter)).catch((e: unknown) => {
    thrown = e;
  });
  return { updates, thrown };
}

describe('an attribute name taken from a parameter (#8950)', () => {
  it('updates the reader after the resource it reads, as CloudFormation does', async () => {
    const run = await deploy(REF);
    expect(run.thrown).toBeUndefined();
    expect(run.updates).toEqual([
      ['Src', 'v2'],
      ['Topic', 'v2'],
    ]);
  });

  it('updates the reader when the name comes from a NoEcho parameter', async () => {
    const run = await deploy(REF, { NoEcho: true });
    expect(run.thrown).toBeUndefined();
    expect(run.updates).toEqual([
      ['Src', 'v2'],
      ['Topic', 'v2'],
    ]);
  });

  it('leaves the reader alone when the parameter names an attribute that does not move', async () => {
    const run = await deploy(REF, { Default: 'Type' }, 'String');
    expect(run.thrown).toBeUndefined();
    expect(run.updates).toEqual([['Src', 'v2']]);
  });

  it('refuses an attribute name CloudFormation rejects, before anything is changed', async () => {
    const run = await deploy(JOIN);
    expect((run.thrown as Error).message).toContain('The attribute name in a Fn::GetAtt of Src');
    expect(run.updates).toEqual([]);
  });

  const diff = (
    attribute: unknown,
    parameter?: Record<string, unknown>,
    options = {},
    displayName?: string
  ) =>
    computeStackDiff(
      state(displayName),
      template(attribute, parameter),
      'us-east-1',
      'Producer',
      backend() as unknown as S3StateBackend,
      new DiffCalculator(),
      options
    );

  it('shows the reader in the diff only when the attribute it names moves', async () => {
    const moved = await diff(REF);
    expect(moved.changes.get('Topic')?.changeType).toBe('UPDATE');
    const still = await diff(REF, { Default: 'Type' }, {}, 'String');
    expect(still.changes.get('Topic')?.changeType).toBe('NO_CHANGE');
  });

  // The resolver answers `v1` for every read, so only the promotion can mark the topic.
  it.each([
    ['Type', 'NO_CHANGE'],
    ['Value', 'UPDATE'],
    ['***', 'UPDATE'],
    ['{{resolve:ssm:/x}}', 'UPDATE'],
    ['', 'UPDATE'],
  ])('plans the reader when the name resolves to "%s": %s', async (value, expected) => {
    const resolve = async (input: unknown): Promise<unknown> => {
      if (typeof input !== 'object' || input === null) return input;
      if ('Ref' in input) return value;
      return 'Fn::GetAtt' in input ? 'v1' : input;
    };
    const changes = await new DiffCalculator().calculateDiff(state(), template(REF), resolve);
    expect(changes.get('Topic')?.changeType).toBe(expected);
  });

  it.each(['Value', 'Type'])('does not show which attribute a parent-fed NoEcho name reads (%s)', async (value) => {
    const recorded = value === 'Type' ? 'String' : 'v1';
    const result = await diff(
      REF,
      { Default: value },
      { inheritedNoEchoParameters: new Set(['Attr']) },
      recorded
    );
    expect(result.changes.get('Topic')?.changeType).toBe('UPDATE');
  });

  it('reports a rejected attribute name as blocking in the diff', async () => {
    const result = await diff(JOIN, undefined, { preflight: { registry: new ProviderRegistry() } });
    expect(JSON.stringify(result.blocking)).toContain('The attribute name in a Fn::GetAtt of Src');
  });
});
