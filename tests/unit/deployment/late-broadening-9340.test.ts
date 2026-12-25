/** go-to-k/cdkd#9340: `--require-approval=broadening` over values the deploy itself moves. */
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { ChangeAllowance } from '../../../src/analyzer/allow-change.js';
import { grantsBeyondPlan, settleMovedGrants } from '../../../src/analyzer/moved-grants.js';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import type { DeploymentApprovalRequest } from '../../../src/deployment/deploy-engine/options.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceChange, ResourceState } from '../../../src/types/state.js';
import { STATE_SCHEMA_VERSION_CURRENT } from '../../../src/types/state.js';

vi.mock('../../../src/utils/aws-clients.js', async (importOriginal) =>
  (await import('./_inert-cloudformation-client.js')).withInertCloudFormationClient(importOriginal)
);
vi.mock('../../../src/utils/logger.js', () => {
  const fns = {
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: () => fns,
  };
  return { getLogger: () => fns };
});
/** Answers a `Fn::GetAtt` from the records it is handed, as the resolver does. */
vi.mock('../../../src/deployment/intrinsic-function-resolver.js', () => {
  const resolve = (value: unknown, context: { resources: Record<string, ResourceState> }): unknown => {
    if (Array.isArray(value)) return value.map((item) => resolve(item, context));
    if (value === null || typeof value !== 'object') return value;
    const read = (value as Record<string, unknown>)['Fn::GetAtt'] as [string, string] | undefined;
    if (read) return context.resources[read[0]]?.attributes?.[read[1]];
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, resolve(item, context)])
    );
  };
  return {
    IntrinsicFunctionResolver: vi.fn(() => ({
      getPhysicalIdFallbackCount: vi.fn().mockReturnValue(0),
      resetPhysicalIdFallbackCount: vi.fn(),
      resolve: vi.fn(async (value: unknown, context: never) => resolve(value, context)),
      resolveParameters: vi.fn().mockResolvedValue({}),
      evaluateConditions: vi.fn().mockResolvedValue({}),
    })),
  };
});

const NARROW = '10.0.0.0/8';
const OPEN = '0.0.0.0/0';
const rules = (CidrIp: unknown) => ({
  SecurityGroupIngress: [{ IpProtocol: 'tcp', FromPort: 22, ToPort: 22, CidrIp }],
});

const PRODUCERS = {
  parameter: { type: 'AWS::SSM::Parameter', attribute: 'Value', property: 'Value' },
  custom: { type: 'Custom::Cidr', attribute: 'Cidr', property: 'Input' },
} as const;

describe('an ARN only the deploy knows', () => {
  const before = 'arn:aws:iam::123456789012:role/reader';
  const after = 'arn:aws:iam::123456789012:role/admin';
  const trust = (AWS: unknown) => ({
    Statement: [{ Effect: 'Allow', Action: 'sts:AssumeRole', Principal: { AWS } }],
  });
  const row = (type: string, Properties: Record<string, unknown> = {}) => ({ Type: type, Properties });
  const child = (output: unknown) => ({
    template: {
      Parameters: { In: { Type: 'String' } },
      Resources: {
        Role: row('AWS::IAM::Role'),
        Held: row('AWS::SSM::Parameter', { Type: 'String', Value: after }),
        Cr: row('Custom::Arn'),
      },
      Outputs: { Out: { Value: output } },
    } as unknown as CloudFormationTemplate,
    identity: 'child',
    childTemplate: () => undefined,
  });

  it.each([
    ['the ARN of a role in a nested stack', { 'Fn::GetAtt': ['Role', 'Arn'] }, false],
    ['a value a nested stack stores', { 'Fn::GetAtt': ['Held', 'Value'] }, true],
    ['a nested custom resource', { 'Fn::GetAtt': ['Cr', 'Arn'] }, true],
    ['a nested parameter', { Ref: 'In' }, true],
    ['a literal output', after, true],
    ['a custom resource of the stack', undefined, true],
  ])('%s', async (_name, output, asks) => {
    const nested = output !== undefined;
    const read = { 'Fn::GetAtt': nested ? ['Kid', 'Outputs.Out'] : ['Kid', 'Arn'] };
    const type = nested ? 'AWS::CloudFormation::Stack' : 'Custom::Arn';
    const kid = {
      logicalId: 'Kid',
      changeType: 'UPDATE' as const,
      resourceType: type,
      desiredProperties: {},
      propertyChanges: [{ path: 'X', oldValue: 1, newValue: 2, requiresReplacement: false }],
    };
    const { unjudged } = await settleMovedGrants({
      changes: new Map<string, ResourceChange>([
        ['Kid', kid],
        [
          'Trusted',
          {
            logicalId: 'Trusted',
            changeType: 'UPDATE',
            resourceType: 'AWS::IAM::Role',
            desiredProperties: { AssumeRolePolicyDocument: trust(read) },
            propertyChanges: [
              {
                path: 'AssumeRolePolicyDocument',
                oldValue: trust(before),
                newValue: trust(read),
                requiresReplacement: false,
                inPlacePropagated: true,
              },
            ],
          },
        ],
      ]),
      records: {
        Kid: { physicalId: 'k', resourceType: type, properties: {}, attributes: {} },
      } as Record<string, ResourceState>,
      template: { Resources: { Kid: row(type) } } as unknown as CloudFormationTemplate,
      childTemplate: (id) => (id === 'Kid' && nested ? child(output) : undefined),
      resolve: async (value) => value,
    });
    const paths = grantsBeyondPlan(
      'AWS::IAM::Role',
      { AssumeRolePolicyDocument: trust(before) },
      { AssumeRolePolicyDocument: trust(after) },
      unjudged.get('Trusted')!
    );
    expect(paths.length > 0).toBe(asks);
  });
});

describe('--require-approval=broadening over a value the deploy moves (#9340)', () => {
  const approve = vi.fn<(request: DeploymentApprovalRequest) => Promise<boolean>>();
  const update = vi.fn();
  beforeEach(() => vi.clearAllMocks());

  async function deploy(
    kind: keyof typeof PRODUCERS,
    after: string,
    options: Record<string, unknown> = {}
  ) {
    const { type, attribute, property } = PRODUCERS[kind];
    const reads = { 'Fn::GetAtt': ['Source', attribute] };
    const template = {
      Resources: {
        Source: { Type: type, Properties: { [property]: after } },
        Sg: {
          Type: 'AWS::EC2::SecurityGroup',
          Properties: rules(reads),
          Metadata: { 'aws:cdk:path': 'S/Sg/Resource' },
        },
      },
    } as unknown as CloudFormationTemplate;
    const state = {
      version: STATE_SCHEMA_VERSION_CURRENT,
      region: 'us-east-1',
      stackName: 'S',
      lastModified: 0,
      outputs: {},
      resources: {
        Source: {
          physicalId: 'source',
          resourceType: type,
          properties: { [property]: NARROW },
          attributes: { [attribute]: NARROW },
          dependencies: [],
        },
        Sg: {
          physicalId: 'sg-1',
          resourceType: 'AWS::EC2::SecurityGroup',
          properties: rules(NARROW),
          attributes: {},
          dependencies: ['Source'],
        },
      },
    };
    const changes: ResourceChange[] = [
      {
        logicalId: 'Source',
        changeType: 'UPDATE',
        resourceType: type,
        currentProperties: { [property]: NARROW },
        desiredProperties: { [property]: after },
        propertyChanges: [
          { path: property, oldValue: NARROW, newValue: after, requiresReplacement: false },
        ],
      },
      {
        logicalId: 'Sg',
        changeType: 'UPDATE',
        resourceType: 'AWS::EC2::SecurityGroup',
        currentProperties: rules(NARROW),
        desiredProperties: rules(reads),
        propertyChanges: [
          {
            path: 'SecurityGroupIngress',
            oldValue: rules(NARROW).SecurityGroupIngress,
            newValue: rules(reads).SecurityGroupIngress,
            requiresReplacement: false,
            inPlacePropagated: true,
          },
        ],
      },
    ];
    update.mockImplementation(async (logicalId: string) => ({
      physicalId: logicalId === 'Sg' ? 'sg-1' : 'source',
      attributes: logicalId === 'Sg' ? {} : { [attribute]: after },
    }));
    const provider = { create: vi.fn(), update, delete: vi.fn(), getAttribute: vi.fn() };
    const engine = new DeployEngine(
      {
        getState: vi.fn().mockResolvedValue({ state, etag: 'e' }),
        saveState: vi.fn().mockResolvedValue('e2'),
        listStacks: vi.fn().mockResolvedValue([]),
      } as never,
      { acquireLockWithRetry: vi.fn().mockResolvedValue(true), releaseLock: vi.fn() } as never,
      {
        buildGraph: vi.fn().mockReturnValue({}),
        getExecutionLevels: vi.fn().mockReturnValue([['Source'], ['Sg']]),
        getDirectDependencies: vi.fn((_graph: unknown, id: string) =>
          id === 'Sg' ? ['Source'] : []
        ),
      } as never,
      {
        calculateDiff: vi.fn().mockResolvedValue(new Map(changes.map((c) => [c.logicalId, c]))),
        hasChanges: vi.fn().mockReturnValue(true),
        filterByType: vi.fn((all: Map<string, ResourceChange>, wanted: string) =>
          [...all.values()].filter((c) => c.changeType === wanted)
        ),
      } as never,
      {
        getProvider: vi.fn().mockReturnValue(provider),
        getProviderFor: vi.fn().mockReturnValue({ provider, provisionedBy: 'sdk' }),
        getRegisteredTypes: vi.fn().mockReturnValue([]),
        validateResourceTypes: vi.fn(),
        validateResourceProperties: vi.fn(),
      } as never,
      {
        dryRun: false,
        requireApproval: 'broadening',
        approveDeployment: approve,
        noRollback: true,
        ...options,
      } as never,
      'us-east-1',
      {
        updateForStack: vi.fn().mockResolvedValue(undefined),
        prefetch: vi.fn().mockResolvedValue(undefined),
        lookup: vi.fn().mockResolvedValue(null),
        loadCount: 1,
        patchEntry: vi.fn().mockResolvedValue(undefined),
      } as never
    );
    return engine.deploy('S', template);
  }
  const updated = () => update.mock.calls.map(([logicalId]) => logicalId as string);

  it('asks before any change when the plan knows the new value', async () => {
    approve.mockResolvedValue(false);
    await expect(deploy('parameter', OPEN)).rejects.toThrow('was not approved');
    expect(updated()).toEqual([]);
    expect(approve.mock.calls[0]![0].securityChanges).toContain('Everyone (IPv4)');
  });

  it('asks before the reader is updated when only the deploy knows it', async () => {
    approve.mockResolvedValue(false);
    await expect(deploy('custom', OPEN)).rejects.toThrow();
    expect(updated()).toEqual(['Source']);
    expect(approve).toHaveBeenCalledTimes(1);
    const { securityChanges } = approve.mock.calls[0]![0];
    expect(securityChanges).toContain('Sg (AWS::EC2::SecurityGroup): SecurityGroupIngress');
    expect(securityChanges).not.toContain(OPEN);
  });

  it.each(['parameter', 'custom'] as const)('applies an approved %s value, asked once', async (kind) => {
    approve.mockResolvedValue(true);
    await deploy(kind, OPEN);
    expect(updated()).toEqual(['Source', 'Sg']);
    expect(approve).toHaveBeenCalledTimes(1);
  });

  it.each(['parameter', 'custom'] as const)('honours --allow-change for a %s value', async (kind) => {
    await deploy(kind, OPEN, { allowChange: new ChangeAllowance(['broadening=S/Sg']) });
    expect(updated()).toEqual(['Source', 'Sg']);
    expect(approve).not.toHaveBeenCalled();
  });

  it.each(['never', 'destructive'])('asks nothing at level %s', async (requireApproval) => {
    await deploy('custom', OPEN, { requireApproval });
    expect(updated()).toEqual(['Source', 'Sg']);
    expect(approve).not.toHaveBeenCalled();
  });
});
