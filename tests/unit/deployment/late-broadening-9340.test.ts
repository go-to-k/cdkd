/** go-to-k/cdkd#9340: `--require-approval=broadening` over values the deploy itself moves. */
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { ChangeAllowance } from '../../../src/analyzer/allow-change.js';
import { type ChildStack, grantsBeyondPlan, settleMovedGrants } from '../../../src/analyzer/moved-grants.js';
import { approveLateGrants } from '../../../src/deployment/deployment-approval.js';
import { isRefusedBeforeApplying } from '../../../src/deployment/prior-attempt-scope.js';
import {
  withResourceDeadline,
} from '../../../src/deployment/resource-deadline.js';
import { isMarkedNonRetryable } from '../../../src/deployment/retryable-errors.js';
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

describe('approveLateGrants', () => {
  const change: ResourceChange = {
    logicalId: 'Sg',
    changeType: 'UPDATE',
    resourceType: 'AWS::EC2::SecurityGroup',
    propertyChanges: [
      {
 path: 'SecurityGroupIngress',
 oldValue: rules(NARROW).SecurityGroupIngress,
 newValue: rules(OPEN).SecurityGroupIngress,
 requiresReplacement: false,
 },
      {
 path: 'SecurityGroupEgress',
 oldValue: rules(NARROW).SecurityGroupIngress,
 newValue: rules(OPEN).SecurityGroupIngress,
 requiresReplacement: false,
 },
    ],
  };
  const ask = (
    approveDeployment: (request: DeploymentApprovalRequest) => Promise<boolean>,
    extra: Partial<Parameters<typeof approveLateGrants>[0]> = {},
    allow?: string[]
  ) =>
    approveLateGrants({
      options: { approveDeployment, ...(allow && { allowChange: new ChangeAllowance(allow) }) },
      stackName: 'S',
      change,
      records: {
        Sg: { physicalId: 'sg-1', resourceType: 'AWS::EC2::SecurityGroup', properties: {} },
      },
      ...extra,
    });

  it('reports the question, and asks only about what no rule allows', async () => {
    const onAsked = vi.fn();
    const reportAllowed = vi.fn();
    const approver = vi.fn(async (_request: DeploymentApprovalRequest) => true);
    const rule = ['AWS::EC2::SecurityGroup#SecurityGroupEgress'];
    await expect(ask(approver, { onAsked, reportAllowed }, rule)).resolves.toBe(true);
    expect(onAsked).toHaveBeenCalledTimes(1);
    expect(reportAllowed).toHaveBeenCalledTimes(1);
    const shown = approver.mock.calls[0]![0].securityChanges;
    expect(shown).toContain('SecurityGroupIngress');
    expect(shown).not.toContain('SecurityGroupEgress');
  });

  it('turns a refusal to ask into a decline', async () => {
    await expect(ask(() => Promise.reject(new Error('not interactive')))).resolves.toBe(false);
  });

  it('does not spend the resource deadline on the question', async () => {
    const slow = () => new Promise<boolean>((done) => setTimeout(() => done(true), 80));
    await expect(
      withResourceDeadline(() => ask(slow), {
        warnAfterMs: 20,
        timeoutMs: 40,
        onTimeout: () => new Error('deadline'),
      })
    ).resolves.toBe(true);
  });
});

describe('an ARN only the deploy knows', () => {
  const before = 'arn:aws:iam::123456789012:role/reader';
  const after = 'arn:aws:iam::123456789012:role/admin';
  const trust = (AWS: unknown) => ({
    Statement: [{ Effect: 'Allow', Action: 'sts:AssumeRole', Principal: { AWS } }],
  });
  const row = (type: string, Properties: Record<string, unknown> = {}) => ({ Type: type, Properties });
  const ofRole = (Arn: string): ResourceState =>
    ({
      physicalId: 'r',
      resourceType: 'AWS::IAM::Role',
      properties: {},
      attributes: { Arn },
    }) as unknown as ResourceState;
  const childRecords = { Role: ofRole(before), Other: ofRole(after) };
  const child = (output: unknown): ChildStack => ({
    template: {
      Parameters: { In: { Type: 'String' } },
      Resources: {
        Role: row('AWS::IAM::Role'),
        Other: row('AWS::IAM::Role'),
        Held: row('AWS::SSM::Parameter', { Type: 'String', Value: after }),
        Cr: row('Custom::Arn'),
      },
      Outputs: { Out: { Value: output } },
    } as unknown as CloudFormationTemplate,
    records: childRecords,
    resolve: async (value) => {
      const branch = (value as { 'Fn::If'?: unknown[] })['Fn::If'];
      if (branch !== undefined) value = branch[2];
      const read = (value as { 'Fn::GetAtt'?: [keyof typeof childRecords, string] })['Fn::GetAtt'];
      return read === undefined ? value : childRecords[read[0]]?.attributes?.[read[1]];
    },
    child: async () => undefined,
  });

  it.each([
    ['the ARN of a role in a nested stack', { 'Fn::GetAtt': ['Role', 'Arn'] }, false],
    ['the ARN of another role than before', { 'Fn::GetAtt': ['Other', 'Arn'] }, true],
    [
      'an ARN the nested stack chooses by a condition',
      { 'Fn::If': ['Admin', { 'Fn::GetAtt': ['Other', 'Arn'] }, { 'Fn::GetAtt': ['Role', 'Arn'] }] },
      true,
    ],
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
        Kid: {
          physicalId: 'k',
          resourceType: type,
          properties: {},
          attributes: nested ? { 'Outputs.Out': before } : { Arn: before },
        },
      } as Record<string, ResourceState>,
      template: { Resources: { Kid: row(type) } } as unknown as CloudFormationTemplate,
      child: async (id) => (id === 'Kid' && nested ? child(output) : undefined),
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
    let throttled = options['throttleReaderOnce'] === true;
    update.mockImplementation(async (logicalId: string) => {
      if (logicalId === 'Sg' && throttled) {
        throttled = false;
        throw Object.assign(new Error('Rate exceeded'), {
          name: 'ThrottlingException',
          $metadata: { httpStatusCode: 429 },
        });
      }
      return {
        physicalId: logicalId === 'Sg' ? 'sg-1' : 'source',
        attributes: logicalId === 'Sg' ? {} : { [attribute]: after },
      };
    });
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
    const refused = await deploy('custom', OPEN).then(
      () => undefined,
      (error: unknown) => error
    );
    const chain = [];
    for (let e = refused as { cause?: unknown } | undefined; e; e = e.cause as typeof e) chain.push(e);
    const refusal = chain.find((e) => (e as { code?: string }).code === 'LATE_GRANT_NOT_APPROVED');
    expect(refusal).toBeDefined();
    expect(isMarkedNonRetryable(refusal)).toBe(true);
    expect(isRefusedBeforeApplying(refusal, 'Sg')).toBe(true);
    expect((refusal as Error).message).not.toContain(OPEN);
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

  it('does not ask again when the approved update is retried', async () => {
    approve.mockResolvedValue(true);
    await deploy('custom', OPEN, { throttleReaderOnce: true });
    expect(updated()).toEqual(['Source', 'Sg', 'Sg']);
    const late = approve.mock.calls.filter(([request]) => request.securityChanges?.includes('Sg'));
    expect(late).toHaveLength(1);
  });

  it.each(['never', 'destructive'])('asks nothing at level %s', async (requireApproval) => {
    await deploy('custom', OPEN, { requireApproval });
    expect(updated()).toEqual(['Source', 'Sg']);
    expect(approve).not.toHaveBeenCalled();
  });
});
